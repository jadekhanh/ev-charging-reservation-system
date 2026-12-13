/**
 * Users service talks to database and decides who may do what.
 *
 * Every function takes the caller's id and reloads that account: the stored role decides, never
 * the role claimed by the token.
 */
import { Prisma, UserRole } from "@prisma/client";
import bcrypt from "bcrypt";
import prisma from "../../config/prisma";
import { ADMIN_BOOTSTRAP_LOCK } from "../auth/bootstrapAdmin";
import { getReservationsByUserId } from "../reservations/reservations.service";
import { ApiError } from "../../utils/ApiError";
import { hashPassword } from "../../utils/password";

/** Who is calling. Deliberately no role: it is read from the database. */
export type Actor = { id: string };

type CreateUserInput = {
    email: string;
    password: string;
    role?: UserRole;
};

type UpdateUserInput = Partial<CreateUserInput> & { currentPassword?: string };

type CurrentActor = { id: string; role: UserRole };

// never includes passwordHash
const userSelect = { id: true, email: true, role: true } as const;

const forbidden = () => new ApiError(403, "Do not have permission to access");

async function loadActor(db: Prisma.TransactionClient, actor: Actor): Promise<CurrentActor> {
    const current = actor.id
        ? await db.user.findUnique({ where: { id: actor.id }, select: { id: true, role: true } })
        : null;
    if (!current) {
        throw new ApiError(401, "Authentication required");
    }
    return current;
}

function assertAdmin(current: CurrentActor) {
    if (current.role !== UserRole.ADMIN) throw forbidden();
}

function assertMayUpdate(current: CurrentActor, targetId: string, input: UpdateUserInput) {
    const self = current.id === targetId;
    if (!self) assertAdmin(current);
    if (self && input.role !== undefined) {
        throw new ApiError(403, "You cannot change your own role");
    }
}

/** Call only inside withUserLock, or two removals could each see the other admin. */
async function assertAnotherAdmin(tx: Prisma.TransactionClient) {
    if ((await tx.user.count({ where: { role: UserRole.ADMIN } })) <= 1) {
        throw new ApiError(409, "Cannot remove the last administrator");
    }
}

/**
 * Runs a user write in one transaction holding the admin advisory lock, so every check made in
 * `work` still holds when it writes. Read Committed: it sees what the previous holder committed.
 */
async function withUserLock<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    const [lockClass, lockId] = ADMIN_BOOTSTRAP_LOCK;
    try {
        return await prisma.$transaction(
            async (tx) => {
                await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
                await tx.$executeRaw`SET LOCAL statement_timeout = '8s'`;
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(${lockClass}::int, ${lockId}::int)`;
                return work(tx);
            },
            { isolationLevel: "ReadCommitted", maxWait: 5000, timeout: 15000 },
        );
    } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError) {
            if (error.code === "P2002") {
                throw new ApiError(409, "Duplicate value already exists");
            }
            if (error.code === "P2003") {
                throw new ApiError(409, "User has related records and cannot be deleted");
            }
        }
        throw error;
    }
}

/**
 * Get all users by email in ascending order (ADMIN)
 */
export async function getAllUsers(actor: Actor) {
    assertAdmin(await loadActor(prisma, actor));
    return prisma.user.findMany({
        select: userSelect,
        orderBy: {
            email: "asc",
        },
    });
}

/**
 * Get a user by their id (ADMIN)
 */
export async function getUserById(actor: Actor, id: string) {
    assertAdmin(await loadActor(prisma, actor));
    const user = await prisma.user.findUnique({
        where: {id},
        select: {
            ...userSelect,
            reservations: {
                // avoid over-fetching reservation fields
                select: {
                    id: true,
                    startTime: true,
                    endTime: true,
                },
            },
        },
    });
    if (!user) {
        throw new ApiError(404, "User not found");
    }
    return user;
}

/**
 * Get a user's reservations (that user or ADMIN)
 */
export async function getUserReservations(actor: Actor, userId: string) {
    const current = await loadActor(prisma, actor);
    if (current.id !== userId) assertAdmin(current);
    return getReservationsByUserId(userId);
}

/**
 * Create a new user (ADMIN). Defaults to CUSTOMER.
 */
export async function createUser(actor: Actor, input: CreateUserInput) {
    // refuse before spending a bcrypt hash; the check that counts is inside the transaction
    assertAdmin(await loadActor(prisma, actor));
    const passwordHash = await hashPassword(input.password);

    return withUserLock(async (tx) => {
        assertAdmin(await loadActor(tx, actor));
        return tx.user.create({
            data: {
                email: input.email,
                passwordHash,
                role: input.role ?? UserRole.CUSTOMER,
            },
            select: userSelect,
        });
    });
}

/**
 * Update a user.
 * Customers: only themselves, never role. Admins: anyone, but never their own role.
 * Changing your own email or password needs currentPassword.
 */
export async function updateUser(actor: Actor, id: string, input: UpdateUserInput) {
    const current = await loadActor(prisma, actor);
    assertMayUpdate(current, id, input);

    // bcrypt runs before the transaction so the lock is held only briefly
    let verifiedHash: string | undefined;
    if (current.id === id && (input.email !== undefined || input.password !== undefined)) {
        if (!input.currentPassword) {
            throw new ApiError(400, "currentPassword is required");
        }
        const stored = await prisma.user.findUnique({ where: { id }, select: { passwordHash: true } });
        if (!stored || !(await bcrypt.compare(input.currentPassword, stored.passwordHash))) {
            throw new ApiError(403, "Current password is incorrect");
        }
        verifiedHash = stored.passwordHash;
    }
    const passwordHash =
        input.password === undefined ? undefined : await hashPassword(input.password);

    return withUserLock(async (tx) => {
        assertMayUpdate(await loadActor(tx, actor), id, input);

        const target = await tx.user.findUnique({
            where: { id },
            select: { role: true, passwordHash: true },
        });
        if (!target) {
            throw new ApiError(404, "User not found");
        }
        if (verifiedHash !== undefined && target.passwordHash !== verifiedHash) {
            throw new ApiError(409, "Password was changed during this request; try again");
        }
        if (target.role === UserRole.ADMIN && input.role === UserRole.CUSTOMER) {
            await assertAnotherAdmin(tx);
        }

        // explicit allowlist: nothing else from the caller is ever written
        return tx.user.update({
            where: {id},
            data: { email: input.email, passwordHash, role: input.role },
            select: userSelect,
        });
    });
}

/**
 * Delete a user by their id (ADMIN). The last ADMIN cannot be deleted.
 */
export async function deleteUser(actor: Actor, id: string) {
    return withUserLock(async (tx) => {
        assertAdmin(await loadActor(tx, actor));

        const target = await tx.user.findUnique({ where: { id }, select: { role: true } });
        if (!target) {
            throw new ApiError(404, "User not found");
        }
        if (target.role === UserRole.ADMIN) {
            await assertAnotherAdmin(tx);
        }

        return tx.user.delete({ where: {id}, select: userSelect });
    });
}
