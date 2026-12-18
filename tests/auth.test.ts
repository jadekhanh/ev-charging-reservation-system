import { UserRole } from "@prisma/client";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/config/prisma";
import { registerUser } from "../src/modules/auth/auth.service";
import { resetState } from "./support/resetState";

/**
 * Test suite for Authorization API
 */
describe("Auth API", () => {
  // before each test, delete all notifications, payments, sessions, pricing rules, reservations, chargers, stations, and users
  beforeEach(async () => {
    await resetState({ redis: false });
  });

  it("should register a new user", async () => {
    // create a response from requesting app to register a new user
    const email = `user-${crypto.randomUUID()}@test.com`;
    const password = "jellycathash6";
    const response = await request(app).post("/api/auth/register").send({
      email,
      password,
    });

    // expect response status code to be 201
    expect(response.status).toBe(201);
    // expect response success to be true
    expect(response.body.success).toBe(true);
    // expect the response body data to have the expected email
    expect(response.body.data.email).toBe(email);
    // expect response body to not include password hash
    expect(response.body.data.passwordHash).toBeUndefined();
    // a normal registration is stored as a customer
    expect(response.body.data.role).toBe(UserRole.CUSTOMER);
    const stored = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(stored.role).toBe(UserRole.CUSTOMER);
  });

  // logs in as the given user and expects an admin-only route to refuse the token
  async function expectNoAdminAccess(email: string, password: string) {
    const login = await request(app).post("/api/auth/login").send({ email, password });
    expect(login.statusCode).toBe(200);
    expect(login.body.data.user.role).toBe(UserRole.CUSTOMER);

    const response = await request(app)
      .get("/api/users")
      .set("Authorization", `Bearer ${login.body.data.token}`);
    expect(response.statusCode).toBe(403);
  }

  it("should ignore an ADMIN role sent to public registration", async () => {
    const email = `user-${crypto.randomUUID()}@test.com`;
    const password = "jellycathash6";
    const response = await request(app)
      .post("/api/auth/register")
      .send({ email, password, role: UserRole.ADMIN });

    expect(response.statusCode).toBe(201);
    expect(response.body.data.role).toBe(UserRole.CUSTOMER);
    const stored = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(stored.role).toBe(UserRole.CUSTOMER);
    await expectNoAdminAccess(email, password);
  });

  it("should ignore an unexpected ADMIN field passed directly to the service", async () => {
    const email = `user-${crypto.randomUUID()}@test.com`;
    const password = "jellycathash6";
    // the cast simulates an untyped caller, such as a request body
    const input = { email, password, role: UserRole.ADMIN } as Parameters<typeof registerUser>[0];

    const user = await registerUser(input);

    expect(user.role).toBe(UserRole.CUSTOMER);
    const stored = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(stored.role).toBe(UserRole.CUSTOMER);
    await expectNoAdminAccess(email, password);
  });

  it("should not register duplicate email", async () => {
    // request app to register a new user
    const email = `user-${crypto.randomUUID()}@test.com`;
    const password = "jellycathash6";
    await request(app).post("/api/auth/register").send({
      email,
      password,
    });

    // create a response to request the app to register the same user
    const response = await request(app).post("/api/auth/register").send({
      email,
      password,
    });

    // expect the response status code to be 409
    expect(response.statusCode).toBe(409);
    // expect the response success to be false
    expect(response.body.success).toBe(false);
  });

  it("should login a registered user", async () => {
    // request app to register a new user
    const email = `user-${crypto.randomUUID()}@test.com`;
    const password = "jellycathash6";
    await request(app).post("/api/auth/register").send({
      email,
      password,
    });

    // create a response to request the app to login into the same user
    const response = await request(app).post("/api/auth/login").send({
      email,
      password,
    });

    // expect the response status code to be 200
    expect(response.statusCode).toBe(200);
    // expect the response body success to be true
    expect(response.body.success).toBe(true);
    // expect the login token to exist
    expect(response.body.data.token).toBeDefined();
    // expect the response body data to have the expected email
    expect(response.body.data.user.email).toBe(email);
    // expect response body to not include password hash
    expect(response.body.data.user.passwordHash).toBeUndefined();
  });

  it("should reject login with a wrong password", async () => {
    // request app to register a new user
    const email = `user-${crypto.randomUUID()}@test.com`;
    const password = "jellycathash6";
    await request(app).post("/api/auth/register").send({
      email,
      password,
    });

    // create a response to request the app to login into the same user with wrong password
    const response = await request(app).post("/api/auth/login").send({
      email,
      password: "wrongpassword",
    });

    // expect the response status to be 401
    expect(response.statusCode).toBe(401);
    // expect the response body success to be false
    expect(response.body.success).toBe(false);
  });

  it("should get current user with valid token", async () => {
    // request app to register a new user
    const email = `user-${crypto.randomUUID()}@test.com`;
    const password = "jellycathash6";
    await request(app).post("/api/auth/register").send({
      email,
      password,
    });

    // create a login response to request the app to log into the same user
    const logInResponse = await request(app).post("/api/auth/login").send({
      email,
      password,
    });

    // retrieve the login token
    const token = logInResponse.body.data.token;

    // create a response to request the app to get the authenticated user using the token
    const response = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${token}`);

    // expect the response status code to be 200
    expect(response.statusCode).toBe(200);
    // expect the response body success to be true
    expect(response.body.success).toBe(true);
    // expect the response body data to have the expected email
    expect(response.body.data.email).toBe(email);
    // expect response body to not include password hash
    expect(response.body.data.passwordHash).toBeUndefined();
  });

  it("should reject current user request without token", async () => {
    // create a response to request the app to get user without token
    const response = await request(app).get("/api/auth/me");

    // expect the response status code to be 401
    expect(response.statusCode).toBe(401);
    // expect the response body success to be false
    expect(response.body.success).toBe(false);
  });

  it("should reject login with unregistered email", async () => {
    // create a login response to request login with unregistered email
    const response = await request(app).post("/api/auth/login").send({
      email: "macaroni@plushies.com",
      password: "macaronihash7",
    });

    // expect response status code to be 401
    expect(response.statusCode).toBe(401);
    // expect response success to be false
    expect(response.body.success).toBe(false);
  });

  it("should reject registration with invalid request body", async () => {
    // request app to register a new user with invalid request body
    const response = await request(app).post("/api/auth/register").send({
      email: "macaroni@plushies.com",
    });

    // expect response status code to be 400
    expect(response.statusCode).toBe(400);
    // expect response success to be false
    expect(response.body.success).toBe(false);
  });
});
