import { NextFunction, Request, Response } from "express";
import { Prisma } from "@prisma/client";
import { ApiError } from "../utils/ApiError";
import { isReservationOverlapViolation } from "../utils/dbErrors";

// routes that receive passwords; unanchored so an absolute-form URL still matches
const PASSWORD_ROUTES = /\/api\/(auth|users)(\/|\?|$)/i;

/**
 * Errors can carry request data: body-parser attaches the raw body, and Prisma messages quote the
 * arguments. For those, log only what identifies the failure.
 */
function logError(error: unknown, req: Request) {
    const details = (typeof error === "object" && error !== null ? error : {}) as Record<string, unknown>;
    const fromBodyParser = "body" in details || "type" in details;

    if (!fromBodyParser && !PASSWORD_ROUTES.test(req.originalUrl)) {
        console.error("Error", error);
        return;
    }

    console.error("Error", {
        name: error instanceof Error ? error.name : typeof error,
        code: details.code ?? details.type,
        method: req.method,
        path: req.originalUrl.split("?")[0],
    });
}

export function errorHandler(
    error: unknown,
    req: Request,
    res: Response,
    next: NextFunction,
) {
    logError(error, req);

    // handles API errors
    if (error instanceof ApiError) {
        return res.status(error.statusCode).json({
            success: false,
            message: error.message,
        });
    }

    // the database refused a booking that overlaps another one
    if (isReservationOverlapViolation(error)) {
        return res.status(409).json({
            success: false,
            message: "This charger time slot is already reserved",
        });
    }

    // handles generic Prisma database errors
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
        // handles duplicated value errors
        if (error.code == "P2002") {
            return res.status(409).json({
                success: false,
                message: "Duplicate value already exists",
            });
        }

        // handles error Prisma could not find request record
        if (error.code === "P2025") {
            return res.status(404).json({
                success: false,
                message: "Record not found",
            });
        }
    }

    // other 500 errors
    return res.status(500).json({
        success: false,
        message: "Internal server error",
    })
}