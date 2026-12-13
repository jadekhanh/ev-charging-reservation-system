/**
 * Users controller handles HTTP requests/responses for users routes.
 * It passes only the caller's id on: authorization is decided in users.service.ts.
 */
import {Request, Response} from "express"
import {
    Actor,
    getAllUsers,
    getUserById,
    deleteUser,
    createUser,
    updateUser,
} from "./users.service";
import { ApiError } from "../../utils/ApiError";

export function actorFrom(req: Request): Actor {
    if (!req.user?.id) {
        throw new ApiError(401, "Authentication required");
    }
    return { id: req.user.id };
}

function userIdParam(req: Request): string {
    const {id} = req.params;
    if (typeof id !== "string") {
        throw new ApiError(400, "Invalid user id");
    }
    return id;
}

/**
 * Get all users
 * GET /api/users
 */
export async function getUsersController(req: Request, res: Response) {
    const users = await getAllUsers(actorFrom(req));

    return res.status(200).json({
        success: true,
        data: users,
    });
}

/**
 * Get a user by their id
 * GET /api/users/:id
 */
export async function getUserByIdController(req: Request, res: Response) {
    const user = await getUserById(actorFrom(req), userIdParam(req));

    return res.status(200).json({
        success: true,
        data: user
    });
}

/**
 * Create a user
 * POST /api/users
 */
export async function createUserController(req: Request, res: Response) {
    const user = await createUser(actorFrom(req), req.body);

    return res.status(201).json({
        success: true,
        data: user,
    });
}

/**
 * Update user fields
 * PUT /api/users/:id
 */
export async function updateUserController(req: Request, res: Response) {
    const updatedUser = await updateUser(actorFrom(req), userIdParam(req), req.body);

    return res.status(200).json({
        success: true,
        data: updatedUser,
    });
}

/**
 * Delete a user by their id
 * DELETE /api/users/:id
 */
export async function deleteUserController(req: Request, res: Response) {
    await deleteUser(actorFrom(req), userIdParam(req));

    return res.status(200).json({
        success: true,
        message: "User deleted successfully",
    });
}
