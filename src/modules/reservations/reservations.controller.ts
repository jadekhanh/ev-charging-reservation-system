/**
 * Reservations controller handles HTTP requests/responses for reservations routes.
 * Reading and changing reservations is authorized in reservations.service.ts.
 */
import {Request, Response} from "express"
import {
    getAllReservations,
    getReservationsByStationId,
    getReservationsByUserId,
    getReservationsByChargerId,
    getReservationById,
    deleteReservation,
    updateReservation,
    cancelReservation,
    createReservationHold,
    confirmReservation,
} from "./reservations.service";
import { ApiError } from "../../utils/ApiError";
import { actorFrom } from "../../utils/actor";

function reservationParam(req: Request): string {
    const value = req.params.id;
    if (typeof value !== "string") {
        throw new ApiError(400, "Invalid reservation id");
    }
    return value;
}

function stationParam(req: Request): string {
    const value = req.params.stationId;
    if (typeof value !== "string") {
        throw new ApiError(400, "Invalid station id");
    }
    return value;
}

function userParam(req: Request): string {
    const value = req.params.userId;
    if (typeof value !== "string") {
        throw new ApiError(400, "Invalid user id");
    }
    return value;
}

function chargerParam(req: Request): string {
    const value = req.params.chargerId;
    if (typeof value !== "string") {
        throw new ApiError(400, "Invalid charger id");
    }
    return value;
}

/**
 * Get all reservations
 * GET /api/reservations
 */
export async function getReservationsController(req: Request, res: Response) {
    const data = await getAllReservations(actorFrom(req));

    return res.status(200).json({
        success: true,
        data,
    });
}

/**
 * Get current user's reservations
 * GET /api/reservations/me
 */
export async function getMyReservationsController(req: Request, res: Response) {
    const actor = actorFrom(req);
    const data = await getReservationsByUserId(actor, actor.id);

    return res.status(200).json({
        success: true,
        data,
    });
}

/**
 * Get all reservations belonging to a station
 * GET /api/stations/:stationId/reservations
 */
export async function getReservationsByStationIdController(req: Request, res: Response) {
    const data = await getReservationsByStationId(actorFrom(req), stationParam(req));

    return res.status(200).json({
        success: true,
        data,
    });
}

/**
 * Get all reservations belonging to a user
 * GET /api/users/:userId/reservations
 */
export async function getReservationsByUserIdController(req: Request, res: Response) {
    const data = await getReservationsByUserId(actorFrom(req), userParam(req));

    return res.status(200).json({
        success: true,
        data,
    });
}

/**
 * Get all reservations belonging to a charger
 * GET /api/chargers/:chargerId/reservations
 */
export async function getReservationsByChargerIdController(req: Request, res: Response) {
    const data = await getReservationsByChargerId(actorFrom(req), chargerParam(req));

    return res.status(200).json({
        success: true,
        data,
    });
}

/**
 * Get a reservation by its id
 * GET /api/reservations/:id
 */
export async function getReservationByIdController(req: Request, res: Response) {
    const data = await getReservationById(actorFrom(req), reservationParam(req));

    return res.status(200).json({
        success: true,
        data,
    });
}

/**
 * Update reservation fields
 * PUT /api/reservations/:id
 */
export async function updateReservationController(req: Request, res: Response) {
    const data = await updateReservation(actorFrom(req), reservationParam(req), req.body);

    return res.status(200).json({
        success: true,
        data,
    });
}

/**
 * Delete a reservation by its id
 * DELETE /api/reservations/:id
 */
export async function deleteReservationController(req: Request, res: Response) {
    await deleteReservation(actorFrom(req), reservationParam(req));

    return res.status(200).json({
        success: true,
        message: "Reservation deleted successfully",
    });
}

/**
 * Cancel a reservation by its id
 * POST /api/reservations/:id/cancel
 */
export async function cancelReservationController(req: Request, res: Response) {
    const data = await cancelReservation(actorFrom(req), reservationParam(req));

    return res.status(200).json({
        success: true,
        data,
    });
}

/**
 * Create a reservation hold by its id
 * POST /api/reservations/hold
 */
export async function createReservationHoldController(req: Request, res: Response) {
    const userId = req.user?.id;

    if (!userId) {
        throw new ApiError(401, "Authentication required");
    }

    const reservation = await createReservationHold({
        ...req.body,
        userId,
    });

    return res.status(201).json({
        success: true,
        data: reservation,
    });
}

/**
 * Confirm a reservation by its id
 * POST /api/reservations/confirm
 */
export async function confirmReservationController(req: Request, res: Response) {
    const userId = req.user?.id;

    if (!userId) {
        throw new ApiError(401, "Authentication required");
    }

    const reservation = await confirmReservation({
        ...req.body,
        userId,
    });

    return res.status(201).json({
        success: true,
        data: reservation,
    });
}