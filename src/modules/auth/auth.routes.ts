/**
 * Auth routes creates router for auth module
 */
import { Router } from "express"
import {
    registerController,
    loginController,
    getCurrentUserController,
} from "./auth.controller";
import { env } from "../../config/env";
import { createAuthLimiter } from "../../middleware/rateLimiter.middleware";
import { requireAuth, allowRole } from "../../middleware/auth.middleware";
import { validateRequest } from "../../middleware/validateRequest.middleware";
import { asyncHandler } from "../../middleware/asyncHandler";
import { UserRole } from "@prisma/client";
import {
    registerSchema,
    loginSchema,
} from "./auth.schema";

const router = Router();

// login counts failed attempts only; registration counts every attempt
const loginLimiter = createAuthLimiter({
    limit: env.AUTH_LOGIN_LIMIT,
    windowMs: 15 * 60 * 1000,
    skipSuccessfulRequests: true,
});
const registerLimiter = createAuthLimiter({
    limit: env.AUTH_REGISTER_LIMIT,
    windowMs: 60 * 60 * 1000,
});

/**
 * Register a new user
 * POST /api/auth/register
 */
router.post("/register", registerLimiter, validateRequest(registerSchema), asyncHandler(registerController));

/**
 * Login user
 * POST /api/auth/login
 */
router.post("/login", loginLimiter, validateRequest(loginSchema), asyncHandler(loginController));

/**
 * Get current authenticated user
 * GET /api/auth/me
 */
router.get("/me", requireAuth, asyncHandler(getCurrentUserController));

export default router;