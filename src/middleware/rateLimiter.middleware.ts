/**
 * Middleware users from spamming API
 */
import rateLimit from "express-rate-limit";

// rateLimit() returns a middleware
export const APIRateLimiter = rateLimit({
    // time window: how long to track requests: 15 minutes converted to ms
    windowMs: 15 * 60 * 1000,
    // limit number of requests within time window per IP
    limit: 100,
    // adds modern rate-limit infor headers so clients can see remaining requests and reset time
    standardHeaders: true,
    // disables deprecated rate limit headers
    legacyHeaders: false,
    // custom response when user exceeds limit, returned as JSON response
    message: {
        success: false,
        message: "Too many requests. Please try again later.",
    }
})

/**
 * Stricter limiter for authentication routes. Keyed by client IP only (never by the account
 * name), so an attacker cannot lock a victim out. With skipSuccessfulRequests only failed
 * attempts count. The store is in memory, so limits are per instance.
 */
export function createAuthLimiter(options: {
    limit: number;
    windowMs: number;
    skipSuccessfulRequests?: boolean;
}) {
    return rateLimit({
        windowMs: options.windowMs,
        limit: options.limit,
        skipSuccessfulRequests: options.skipSuccessfulRequests ?? false,
        standardHeaders: true,
        legacyHeaders: false,
        message: {
            success: false,
            message: "Too many attempts. Please try again later.",
        },
    });
}
