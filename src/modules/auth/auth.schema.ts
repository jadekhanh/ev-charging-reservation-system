import { z } from "zod";

/**
 * Schema for register user
 * All fields are required and must match their data type.
 * There is deliberately no role: public registration only creates customers.
 */
export const registerSchema = z.object({
    email: z.email(),
    password: z.string().min(8), // must at least have 8 chars
});

/**
 * Schema for login user
 * All fields are required and must match their data type
 */
export const loginSchema = z.object({
    email: z.email(),
    password: z.string().min(8), // must at least have 8 chars
}) 
