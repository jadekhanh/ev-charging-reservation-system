/**
 * Auth middleware verifies the JWT, then attaches the user as stored in the database to the request
 */
import { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { UserRole } from "@prisma/client";
import { z } from "zod";
import { env } from "../config/env";
import prisma from "../config/prisma";
import { errorFields, logger } from "../utils/logger";

/** The only claims the server relies on. A role claim, if present, is ignored. */
const claimsSchema = z.object({
    userId: z.string().min(1),
    exp: z.number(), // rejects non-finite values
});

/** Returns the user id of a valid token, otherwise null. Never touches the database. */
function verifiedUserId(token: string): string | null {
    try {
        // signed by this backend with HS256, not expired, not tampered with
        const payload = jwt.verify(token, env.JWT_SECRET, { algorithms: ["HS256"] });
        const claims = claimsSchema.safeParse(payload);
        return claims.success ? claims.data.userId : null;
    } catch (error) {
        // known name and code only: messages can quote parts of the token
        logger.warn("auth_error", errorFields(error));
        return null;
    }
}

const invalidToken = (res: Response) =>
    res.status(401).json({
        success: false,
        message: "Invalid or expired token",
    });

/**
 * Protects routes that require login
 * Is this user logged in?
 */
export async function requireAuth(req: Request, res: Response, next: NextFunction) {
    // read Authorization header from the request
    // expected format: Authorization: Bearer <token>
    const authHeader = req.headers.authorization;

    // check if the header is missing or incorrectly formatted
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return res.status(401).json({
            success: false,
            message: "Missing or invalid authorization token",
        });
    }

    // extract <token> from Authorization header
    const userId = verifiedUserId(authHeader.split(" ")[1]);
    if (!userId) {
        return invalidToken(res);
    }

    // identity and role come from the database, so demotion and deletion apply immediately
    let user: { id: string; role: UserRole } | null;
    try {
        user = await prisma.user.findUnique({
            where: { id: userId },
            select: { id: true, role: true },
        });
    } catch (error) {
        // a database failure is a server error, not a bad token
        return next(error);
    }
    if (!user) {
        return invalidToken(res);
    }

    req.user = {
        id: user.id,
        role: user.role,
    };

    // authorization passes, continue to next middleware/controller
    next();
}

/**
 * Protect routes that allow specific roles
 * Is this user allowed to do this action?
 */
export function allowRole(...allowedRoles: UserRole[]) {

    // returns the actual middleware function
    return function (req: Request, res: Response, next: NextFunction) {

        // if requireAuth() did not run before this, then there's no logged-in user attached to request
        if (!req.user) {
            return res.status(401).json({
                success: false,
                message: "Authentication required",
            });
        }

        // check if this user is included in the list of allowed roles
        if (!allowedRoles.includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                message: "Do not have permission to access",
            });
        }

        // authorization passes, continue to next middleware/controller
        next();
    };
}