import { NextFunction, Request, Response } from "express";
import { Prisma } from "@prisma/client";
import { ApiError } from "../utils/ApiError";
import { isReservationOverlapViolation } from "../utils/dbErrors";
import { errorFields, logger } from "../utils/logger";

/** body-parser error types and the fixed answer for each. Its messages can quote the body. */
const BODY_ERRORS: Record<string, { status: number; message: string }> = {
    "entity.too.large": { status: 413, message: "Request body too large" },
    "entity.parse.failed": { status: 400, message: "Invalid JSON" },
    "encoding.unsupported": { status: 415, message: "Unsupported content encoding" },
    "charset.unsupported": { status: 415, message: "Unsupported charset" },
    "request.aborted": { status: 400, message: "Invalid request" },
    "request.size.invalid": { status: 400, message: "Invalid request" },
};

function bodyError(error: unknown) {
    if (typeof error !== "object" || error === null) return undefined;
    const type = (error as { type?: unknown }).type;
    return typeof type === "string" && Object.prototype.hasOwnProperty.call(BODY_ERRORS, type) ? BODY_ERRORS[type] : undefined;
}

export function errorHandler(
    error: unknown,
    req: Request,
    res: Response,
    next: NextFunction,
) {
    const requestId = res.locals?.requestId;

    // handles API errors (their status is in the access log)
    if (error instanceof ApiError) {
        return res.status(error.statusCode).json({
            success: false,
            message: error.message,
        });
    }

    // the request body was too large, malformed or in an unsupported encoding
    const body = bodyError(error);
    if (body) {
        return res.status(body.status).json({ success: false, message: body.message });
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

    // anything else is a 500: log what identifies it, never its message or request data
    logger.error("unhandled_error", { requestId, method: req.method, ...errorFields(error) });
    return res.status(500).json({
        success: false,
        message: "Internal server error",
    })
}
