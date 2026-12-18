/**
 * Users routes creates router for users module.
 * No allowRole here: users.service.ts authorizes with the role stored in the database.
 */
import {Router} from "express"
import {
    getUsersController,
    getUserByIdController,
    createUserController,
    updateUserController,
    deleteUserController,
} from "./users.controller";
import {
    getReservationsByUserIdController,
} from "../reservations/reservations.controller";
import { requireAuth } from "../../middleware/auth.middleware";
import { validateRequest } from "../../middleware/validateRequest.middleware";
import { asyncHandler } from "../../middleware/asyncHandler";
import {
    createUserSchema,
    updateUserSchema,
} from "./users.schema";

const router = Router();

/**
 * Get all users
 * GET /api/users
 */
router.get("/", requireAuth, asyncHandler(getUsersController));

/**
 * Get all reservations belonging to a user
 * GET /api/users/:userId/reservations
 */
router.get("/:userId/reservations", requireAuth, asyncHandler(getReservationsByUserIdController));

/**
 * Get a user by their id
 * GET /api/users/:id
 */
router.get("/:id", requireAuth, asyncHandler(getUserByIdController));

/**
 * Create user
 * POST /api/users
 */
router.post("/", requireAuth, validateRequest(createUserSchema), asyncHandler(createUserController));

/**
 * Update user fields by their id
 * PUT /api/users/:id
 */
router.put("/:id", requireAuth, validateRequest(updateUserSchema),asyncHandler(updateUserController));

/**
 * Delete a user by their id
 * DELETE /api/users/:id
 */
router.delete("/:id", requireAuth, asyncHandler(deleteUserController));

export default router;