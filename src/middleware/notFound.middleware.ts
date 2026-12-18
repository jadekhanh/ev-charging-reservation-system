/**
 * Middleware for handling unknown routes
 */
import { Request, Response } from "express";

export function notFoundHandler(_req: Request, res: Response) {
    // request reached here because no route matched; the path and query are never echoed
    return res.status(404).json({
        success: false,
        message: "Route not found",
    });
}
