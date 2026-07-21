/**
 * Sessions controller handles HTTP requests/responses for session routes
 */
import { UserRole } from "@prisma/client";
import { Request, Response } from "express";
import { ApiError } from "../../utils/ApiError";
import {
  abortActiveSession,
  checkInSession,
  checkOutSession,
  getAllSessions,
  getSessionById,
  getSessionsByUserId,
  processNoShowReservations,
} from "./sessions.service";

/**
 * Get all charging sessions
 * GET /api/sessions
 */
export async function getSessionsController(req: Request, res: Response) {
  // get all sessions
  const sessions = await getAllSessions();

  return res.status(200).json({
    success: true,
    data: sessions,
  });
}

/**
 * Get current user's charging sessions
 * GET /api/sessions/me
 */
export async function getMySessionsController(req: Request, res: Response) {
  // get user id from request
  const userId = req.user?.id;

  // if user is not authenticated, throw an error
  if (!userId) {
    throw new ApiError(401, "Authentication required");
  }

  // get sessions by user id
  const sessions = await getSessionsByUserId(userId);

  return res.status(200).json({
    success: true,
    data: sessions,
  });
}

/**
 * Get a charging session by its id
 * GET /api/sessions/:id
 */
export async function getSessionByIdController(req: Request, res: Response) {
  // check if session id is valid
  const { id } = req.params;
  if (typeof id !== "string") {
    throw new ApiError(400, "Invalid session id");
  }

  // check if session exists
  const session = await getSessionById(id);
  if (!session) {
    throw new ApiError(404, "Charging session not found");
  }

  // if this user is a customer, check if the user is the customer of the session
  if (req.user?.role === UserRole.CUSTOMER && session.userId !== req.user.id) {
    throw new ApiError(403, "Do not have permission to access this session");
  }

  return res.status(200).json({
    success: true,
    data: session,
  });
}

/**
 * Check in to a confirmed reservation
 * POST /api/sessions/check-in
 */
export async function checkInSessionController(req: Request, res: Response) {
  // get user id from request
  const userId = req.user?.id;

  // if user is not authenticated, throw an error
  if (!userId) {
    throw new ApiError(401, "Authentication required");
  }

  // check in to the session
  const session = await checkInSession(req.body.reservationId, userId);

  return res.status(201).json({
    success: true,
    data: session,
  });
}

/**
 * Check out of an active charging session
 * POST /api/sessions/:id/check-out
 */
export async function checkOutSessionController(req: Request, res: Response) {
  // check if session id is valid
  const { id } = req.params;
  if (typeof id !== "string") {
    throw new ApiError(400, "Invalid session id");
  }

  // check if session exists
  const session = await getSessionById(id);
  if (!session) {
    throw new ApiError(404, "Charging session not found");
  }

  // if this user is a customer, check if the user is the customer of the session
  if (req.user?.role === UserRole.CUSTOMER && session.userId !== req.user.id) {
    throw new ApiError(403, "Do not have permission to check out this session");
  }

  const result = await checkOutSession({
    sessionId: id,
    kwhDelivered: req.body.kwhDelivered,
  });

  return res.status(200).json({
    success: true,
    data: result,
  });
}

/**
 * Process no-show reservations: all confirmed reservations that are not checked in by the 15-miute grace period
 * POST /api/sessions/process-no-shows
 */
export async function processNoShowsController(_req: Request, res: Response) {
  // process no-show reservations
  const cancelledReservations = await processNoShowReservations();

  return res.status(200).json({
    success: true,
    data: cancelledReservations,
  });
}

/**
 * Abort an active charging session
 * POST /api/sessions/:id/abort
 */
export async function abortSessionController(req: Request, res: Response) {
  // check if session id is valid
  const { id } = req.params;
  if (typeof id !== "string") {
    throw new ApiError(400, "Invalid session id");
  }

  // abort the active session
  const session = await abortActiveSession(id);

  return res.status(200).json({
    success: true,
    data: session,
  });
}
