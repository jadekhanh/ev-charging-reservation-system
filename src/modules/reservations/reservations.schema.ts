import { z } from "zod";

/**
 * Schema for creating reservation
 * All fields are required and have to match their data type
 */
export const createReservationHoldSchema = z.object({
    userId: z.uuid(),
    stationId: z.uuid(),
    chargerId: z.uuid(),
    startTime: z.coerce.date(),
    endTime: z.coerce.date(),
});

/**
 * Schema for confirm reservation
 * All fields are required and have to match their data type
 */
export const confirmReservationSchema = createReservationHoldSchema;

/** The only fields an update may change. Anything else is rejected, not silently dropped. */
function updateFields<T extends z.ZodType>(time: T) {
    return z
        .strictObject({
            startTime: time.optional(),
            endTime: time.optional(),
            chargerId: z.uuid().optional(),
        })
        .refine((value) => Object.values(value).some((field) => field !== undefined), {
            message: "No fields to update",
        });
}

/**
 * Schema for updating reservation (request body). Times must be ISO 8601 strings: coercion would
 * turn null into 1970.
 */
export const updateReservationSchema = updateFields(
    z.iso.datetime({ offset: true }).transform((value) => new Date(value)),
);

/** The same rules for the service, which receives Date objects. */
export const reservationUpdateSchema = updateFields(z.date());

const storedTime = z.iso.datetime().transform((value) => new Date(value));

/**
 * A hold as stored in Redis. holdId makes each stored value unique; holds written before it
 * existed (they live 5 minutes) do not have one.
 */
export const storedHoldSchema = z
    .object({
        holdId: z.uuid().optional(),
        userId: z.uuid(),
        stationId: z.uuid(),
        chargerId: z.uuid(),
        startTime: storedTime,
        endTime: storedTime,
    })
    .refine((hold) => hold.endTime > hold.startTime);
