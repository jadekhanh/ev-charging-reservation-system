import { z } from "zod";

/**
 * Schema for checking in a session
 */
export const checkInSessionSchema = z.object({
  // must have a reservation id
  reservationId: z.uuid(),
});

/**
 * Schema for checking out a session
 */
export const checkOutSessionSchema = z.object({
  // may have kwh delivered, but must be positive
  kwhDelivered: z.coerce.number().positive().optional(),
});
