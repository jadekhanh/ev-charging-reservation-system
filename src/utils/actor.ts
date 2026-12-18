/**
 * Who is calling a service. Only the id comes from the token: the role is always read from the
 * database, so a stale role claim neither grants nor denies anything.
 */
import { Prisma, UserRole } from "@prisma/client";
import { Request } from "express";
import { ApiError } from "./ApiError";

/** Deliberately no role. */
export type Actor = { id: string };

export type CurrentActor = { id: string; role: UserRole };

export const forbidden = (message = "Do not have permission to access") =>
    new ApiError(403, message);

export function actorFrom(req: Request): Actor {
    if (!req.user?.id) {
        throw new ApiError(401, "Authentication required");
    }
    return { id: req.user.id };
}

/** Pass the transaction client when the answer must hold for a write in that transaction. */
export async function loadActor(db: Prisma.TransactionClient, actor: Actor): Promise<CurrentActor> {
    const current = actor.id
        ? await db.user.findUnique({ where: { id: actor.id }, select: { id: true, role: true } })
        : null;
    if (!current) {
        throw new ApiError(401, "Authentication required");
    }
    return current;
}

export function assertAdmin(current: CurrentActor) {
    if (current.role !== UserRole.ADMIN) throw forbidden();
}
