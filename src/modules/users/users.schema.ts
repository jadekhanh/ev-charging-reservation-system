import { z } from "zod";
import { UserRole } from "@prisma/client";
import { newPasswordSchema } from "../../utils/password";

/**
 * Schema for creating user
 * All fields are required except for role
 */
export const createUserSchema = z.object({
    // has to be an email
    email: z.email(),
    password: newPasswordSchema,
    // role has to be UserRole type and can be optional
    role: z.enum(UserRole).optional(),
});

/**
 * Schema for updating user
 * All fields are optional; who may change which is decided in users.service.ts
 */
export const updateUserSchema = createUserSchema.partial().extend({
    // required there when users change their own email or password
    currentPassword: z.string().min(1).optional(),
});
