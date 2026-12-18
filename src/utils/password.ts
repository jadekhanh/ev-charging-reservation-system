/**
 * Rules and hashing for passwords being set. Login deliberately does not use them, so passwords
 * stored before a rule existed keep working.
 */
import bcrypt from "bcrypt";
import { z } from "zod";
import { ApiError } from "./ApiError";

/** bcrypt ignores everything after this many bytes. */
const MAX_PASSWORD_BYTES = 72;

export const newPasswordSchema = z
    .string()
    .min(8)
    .refine((value) => Buffer.byteLength(value, "utf8") <= MAX_PASSWORD_BYTES, {
        message: `Password must be at most ${MAX_PASSWORD_BYTES} bytes`,
    })
    .refine((value) => !value.includes("\0"), { message: "Password must not contain a NUL byte" });

/** Re-checks the rules so a direct service call cannot skip them. */
export async function hashPassword(password: string): Promise<string> {
    if (!newPasswordSchema.safeParse(password).success) {
        throw new ApiError(400, "Invalid password");
    }
    return bcrypt.hash(password, 10);
}
