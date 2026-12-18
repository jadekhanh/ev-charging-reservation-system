/**
 * Who may read and change users. Authorization uses the role stored in the database, so several
 * tests sign tokens whose role claim disagrees with it.
 *
 * The global rate limiter allows 100 requests per test file: keep HTTP tests under that.
 */
import { NotificationType, UserRole } from "@prisma/client";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import request from "supertest";
import app from "../src/app";
import { env } from "../src/config/env";
import prisma from "../src/config/prisma";
import { createUser, deleteUser, getAllUsers, updateUser } from "../src/modules/users/users.service";
import { holdBootstrapLock, waitForLockWaiters } from "./support/adminLock";
import { resetState } from "./support/resetState";

const PASSWORD = "synthetic-password";
const NEW_PASSWORD = "another-synthetic-password";
const newEmail = () => `user-${crypto.randomUUID()}@test.com`;

function bearer(userId: string, claimedRole: UserRole) {
  return `Bearer ${jwt.sign({ userId, role: claimedRole }, env.JWT_SECRET, { expiresIn: "1d" })}`;
}

async function makeUser(role: UserRole = UserRole.CUSTOMER) {
  const user = await prisma.user.create({
    data: { email: newEmail(), passwordHash: await bcrypt.hash(PASSWORD, 4), role },
  });
  return { ...user, auth: bearer(user.id, role) };
}

const rows = () => prisma.user.findMany({ orderBy: { id: "asc" } });
const row = (id: string) => prisma.user.findUniqueOrThrow({ where: { id } });
const adminCount = () => prisma.user.count({ where: { role: UserRole.ADMIN } });
const login = (email: string, password: string) =>
  request(app).post("/api/auth/login").send({ email, password });

beforeEach(async () => {
  await resetState();
});

describe("denied user operations", () => {
  it("refuses a customer every admin operation and leaves the database unchanged", async () => {
    const customer = await makeUser();
    const other = await makeUser();
    const before = await rows();

    const attempts = [
      request(app).get("/api/users"),
      request(app).get(`/api/users/${other.id}`),
      request(app).get(`/api/users/${customer.id}`),
      request(app).get(`/api/users/${other.id}/reservations`),
      request(app).post("/api/users").send({ email: newEmail(), password: PASSWORD }),
      request(app).put(`/api/users/${other.id}`).send({ email: newEmail() }),
      request(app).put(`/api/users/${other.id}`).send({ password: NEW_PASSWORD }),
      request(app).put(`/api/users/${other.id}`).send({ role: UserRole.ADMIN }),
      request(app).put(`/api/users/${crypto.randomUUID()}`).send({ email: newEmail() }),
      request(app)
        .put(`/api/users/${customer.id}`)
        .send({ role: UserRole.ADMIN, currentPassword: PASSWORD }),
      request(app).put(`/api/users/${customer.id}`).send({ role: UserRole.CUSTOMER }),
      request(app).delete(`/api/users/${other.id}`),
      request(app).delete(`/api/users/${customer.id}`),
    ];
    for (const attempt of attempts) {
      const response = await attempt.set("Authorization", customer.auth);
      expect(response.status).toBe(403);
    }

    expect(await rows()).toEqual(before);
  });

  it("requires the correct currentPassword to change your own email or password", async () => {
    const customer = await makeUser();
    const admin = await makeUser(UserRole.ADMIN);
    const before = await rows();

    for (const user of [customer, admin]) {
      for (const change of [{ email: newEmail() }, { password: NEW_PASSWORD }]) {
        const missing = await request(app)
          .put(`/api/users/${user.id}`)
          .set("Authorization", user.auth)
          .send(change);
        expect(missing.status).toBe(400);

        const wrong = await request(app)
          .put(`/api/users/${user.id}`)
          .set("Authorization", user.auth)
          .send({ ...change, currentPassword: "not-the-password" });
        expect(wrong.status).toBe(403);
      }
    }

    expect(await rows()).toEqual(before);
  });

  it("refuses an admin changing their own role", async () => {
    const admin = await makeUser(UserRole.ADMIN);
    await makeUser(UserRole.ADMIN);
    const before = await rows();

    for (const role of [UserRole.CUSTOMER, UserRole.ADMIN]) {
      const response = await request(app)
        .put(`/api/users/${admin.id}`)
        .set("Authorization", admin.auth)
        .send({ role, currentPassword: PASSWORD });
      expect(response.status).toBe(403);
    }

    expect(await rows()).toEqual(before);
  });

  it("rejects new passwords over 72 bytes or containing NUL", async () => {
    const admin = await makeUser(UserRole.ADMIN);
    const before = await rows();

    for (const password of ["é".repeat(37), "synthetic\0password"]) {
      const created = await request(app)
        .post("/api/users")
        .set("Authorization", admin.auth)
        .send({ email: newEmail(), password });
      expect(created.status).toBe(400);

      const registered = await request(app)
        .post("/api/auth/register")
        .send({ email: newEmail(), password });
      expect(registered.status).toBe(400);
    }

    expect(await rows()).toEqual(before);
  });

  it("enforces authorization on direct service calls", async () => {
    const customer = await makeUser();
    const other = await makeUser();
    const before = await rows();
    const actor = { id: customer.id };

    await expect(getAllUsers(actor)).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      createUser(actor, { email: newEmail(), password: PASSWORD, role: UserRole.ADMIN }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(updateUser(actor, other.id, { email: newEmail() })).rejects.toMatchObject({
      statusCode: 403,
    });
    await expect(updateUser(actor, customer.id, { role: UserRole.ADMIN })).rejects.toMatchObject({
      statusCode: 403,
    });
    await expect(deleteUser(actor, other.id)).rejects.toMatchObject({ statusCode: 403 });
    await expect(getAllUsers({ id: crypto.randomUUID() })).rejects.toMatchObject({
      statusCode: 401,
    });

    expect(await rows()).toEqual(before);
  });
});

describe("allowed user operations", () => {
  it("lets a customer change their own email and password", async () => {
    const customer = await makeUser();
    const email = newEmail();

    const response = await request(app)
      .put(`/api/users/${customer.id}`)
      .set("Authorization", customer.auth)
      .send({ email, password: NEW_PASSWORD, currentPassword: PASSWORD });

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({ id: customer.id, email, role: UserRole.CUSTOMER });
    const stored = await row(customer.id);
    expect(stored.passwordHash).not.toBe(NEW_PASSWORD);
    expect(await bcrypt.compare(NEW_PASSWORD, stored.passwordHash)).toBe(true);
    expect((await login(email, NEW_PASSWORD)).status).toBe(200);
    expect((await login(email, PASSWORD)).status).toBe(401);
  });

  it("lets a customer see their own profile and reservations", async () => {
    const customer = await makeUser();

    const me = await request(app).get("/api/auth/me").set("Authorization", customer.auth);
    expect(me.status).toBe(200);
    expect(me.body.data).toEqual({ id: customer.id, email: customer.email, role: customer.role });

    const reservations = await request(app)
      .get(`/api/users/${customer.id}/reservations`)
      .set("Authorization", customer.auth);
    expect(reservations.status).toBe(200);
  });

  it("lets an admin create, read, update, promote and delete users", async () => {
    const admin = await makeUser(UserRole.ADMIN);
    const as = (call: request.Test) => call.set("Authorization", admin.auth);
    const email = newEmail();

    const created = await as(request(app).post("/api/users")).send({ email, password: PASSWORD });
    expect(created.status).toBe(201);
    expect(created.body.data).toEqual({ id: expect.any(String), email, role: UserRole.CUSTOMER });
    const { id } = created.body.data;
    expect(await bcrypt.compare(PASSWORD, (await row(id)).passwordHash)).toBe(true);
    expect((await login(email, PASSWORD)).status).toBe(200);

    const list = await as(request(app).get("/api/users"));
    const one = await as(request(app).get(`/api/users/${id}`));
    expect([list.status, one.status]).toEqual([200, 200]);
    expect(JSON.stringify([list.body, one.body])).not.toContain("passwordHash");
    expect((await as(request(app).get(`/api/users/${id}/reservations`))).status).toBe(200);

    const updated = await as(request(app).put(`/api/users/${id}`)).send({
      password: NEW_PASSWORD,
      role: UserRole.ADMIN,
    });
    expect(updated.status).toBe(200);
    expect(updated.body.data.role).toBe(UserRole.ADMIN);
    expect((await login(email, NEW_PASSWORD)).status).toBe(200);

    expect((await as(request(app).delete(`/api/users/${id}`))).status).toBe(200);
    expect(await prisma.user.findUnique({ where: { id } })).toBeNull();
  });

  it("returns 409 for a duplicate email and for deleting a user with records", async () => {
    const admin = await makeUser(UserRole.ADMIN);
    const customer = await makeUser();
    await prisma.notification.create({
      data: {
        userId: customer.id,
        type: NotificationType.RESERVATION_CONFIRMED,
        title: "synthetic",
        body: "synthetic",
      },
    });
    const before = await rows();

    const duplicate = await request(app)
      .post("/api/users")
      .set("Authorization", admin.auth)
      .send({ email: customer.email, password: PASSWORD });
    expect(duplicate.status).toBe(409);

    const deletion = await request(app)
      .delete(`/api/users/${customer.id}`)
      .set("Authorization", admin.auth);
    expect(deletion.status).toBe(409);
    expect(deletion.body.message).toBe("User has related records and cannot be deleted");

    expect(await rows()).toEqual(before);
  });
});

describe("stale token role claims", () => {
  it("gives a demoted admin no admin access", async () => {
    const demoted = await makeUser();
    const other = await makeUser();
    const before = await rows();
    const auth = bearer(demoted.id, UserRole.ADMIN);

    const attempts = [
      request(app).get("/api/users"),
      request(app).get(`/api/users/${other.id}/reservations`),
      request(app)
        .post("/api/users")
        .send({ email: newEmail(), password: PASSWORD, role: UserRole.ADMIN }),
      request(app).put(`/api/users/${other.id}`).send({ role: UserRole.ADMIN }),
      request(app).delete(`/api/users/${other.id}`),
    ];
    for (const attempt of attempts) {
      expect((await attempt.set("Authorization", auth)).status).toBe(403);
    }

    expect(await rows()).toEqual(before);
  });

  it("uses the stored role of a promoted user", async () => {
    const promoted = await makeUser(UserRole.ADMIN);

    const response = await request(app)
      .get("/api/users")
      .set("Authorization", bearer(promoted.id, UserRole.CUSTOMER));

    expect(response.status).toBe(200);
  });

  it("rejects the token of a deleted admin", async () => {
    const other = await makeUser();
    const before = await rows();

    const response = await request(app)
      .delete(`/api/users/${other.id}`)
      .set("Authorization", bearer(crypto.randomUUID(), UserRole.ADMIN));

    expect(response.status).toBe(401);
    expect(await rows()).toEqual(before);
  });
});

describe("last administrator", () => {
  it("cannot delete themselves", async () => {
    const admin = await makeUser(UserRole.ADMIN);

    const response = await request(app)
      .delete(`/api/users/${admin.id}`)
      .set("Authorization", admin.auth);

    expect(response.status).toBe(409);
    expect((await row(admin.id)).role).toBe(UserRole.ADMIN);
  });

  it("can be removed once another admin exists", async () => {
    const admin = await makeUser(UserRole.ADMIN);
    await makeUser(UserRole.ADMIN);

    await deleteUser({ id: admin.id }, admin.id);

    expect(await adminCount()).toBe(1);
  });

  /** Queues both calls on the lock before letting either run, then returns their outcomes. */
  async function contend(start: () => Promise<unknown>[]) {
    const lock = await holdBootstrapLock();
    let attempts: Promise<unknown>[] = [];
    try {
      attempts = start();
      const settled = Promise.allSettled(attempts);
      await waitForLockWaiters(2);
      await lock.release();
      const results = await settled;
      return {
        fulfilled: results.filter((r) => r.status === "fulfilled").length,
        statuses: results.flatMap((r) => (r.status === "rejected" ? [r.reason.statusCode] : [])),
      };
    } finally {
      try {
        await lock.release();
      } finally {
        await Promise.allSettled(attempts);
      }
    }
  }

  it.each([
    [
      "demote each other",
      403,
      (a: string, b: string) => [
        updateUser({ id: a }, b, { role: UserRole.CUSTOMER }),
        updateUser({ id: b }, a, { role: UserRole.CUSTOMER }),
      ],
    ],
    [
      "delete each other",
      401,
      (a: string, b: string) => [deleteUser({ id: a }, b), deleteUser({ id: b }, a)],
    ],
    [
      "delete themselves",
      409,
      (a: string, b: string) => [deleteUser({ id: a }, a), deleteUser({ id: b }, b)],
    ],
  ])(
    "keeps one admin when two admins concurrently %s",
    async (_name, loserStatus, start) => {
      const a = await makeUser(UserRole.ADMIN);
      const b = await makeUser(UserRole.ADMIN);

      const outcome = await contend(() => start(a.id, b.id));

      expect(outcome).toEqual({ fulfilled: 1, statuses: [loserStatus] });
      expect(await adminCount()).toBe(1);
    },
    30000,
  );

  it("rejects a password change if the stored hash changed after it was checked", async () => {
    const user = await makeUser();
    const concurrentHash = await bcrypt.hash("set-by-someone-else", 4);
    const lock = await holdBootstrapLock();
    let attempt: Promise<unknown> = Promise.resolve();
    try {
      attempt = updateUser({ id: user.id }, user.id, {
        password: NEW_PASSWORD,
        currentPassword: PASSWORD,
      });
      const outcome = expect(attempt).rejects.toMatchObject({ statusCode: 409 });
      await waitForLockWaiters(1);
      await prisma.user.update({ where: { id: user.id }, data: { passwordHash: concurrentHash } });
      await lock.release();
      await outcome;
      expect((await row(user.id)).passwordHash).toBe(concurrentHash);
    } finally {
      try {
        await lock.release();
      } finally {
        await Promise.allSettled([attempt]);
      }
    }
  }, 30000);
});
