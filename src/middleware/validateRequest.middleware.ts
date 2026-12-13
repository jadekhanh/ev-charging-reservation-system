/**
 * Middleware to validate request body before controller runs using Zod validation library
 */
import { NextFunction, Request, Response } from "express";
import { z } from "zod";

type RequestValidationSource = "body" | "query" | "params";

// outer function configures middleware, default is "body"
export function validateRequest(schema: z.ZodTypeAny, source: RequestValidationSource = "body") {
    // returned a function which is the actual middleware
    return function (req: Request, res: Response, next: NextFunction) {
        // validate the request [source] against schema rules
        // if returns success, result = { success: true, data: validatedData }
        // if returns failure, result = { success: false, error: ...}
        const result = schema.safeParse(req[source]);

        // if result is false, request [source] is invalid, returns 400 bad request
        if (!result.success) {
            return res.status(400).json({
                success: false,
                message: `Invalid request body ${source}`,
                // format validation errors
                errors: result.error.issues,
            });
        }

        if (source === "body") {
            // replace, never merge: fields the schema does not declare must not reach controllers.
            // Fields it does declare still need their own authorization checks.
            req.body = result.data;
        } else {
            // query and params are validated but NOT sanitized. Express 5 re-parses req.query on
            // every read, so this has no effect for queries: controllers must convert values and
            // pick fields themselves.
            Object.assign(req[source], result.data);
        }
        // validation passes, continue to controller
        next();
    };
}