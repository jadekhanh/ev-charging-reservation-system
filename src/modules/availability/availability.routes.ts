/**
 * Availability routes creates router for availability module
 */
import { Router } from "express";
import { asyncHandler } from "../../middleware/asyncHandler";
import { requireAuth } from "../../middleware/auth.middleware";
import { validateRequest } from "../../middleware/validateRequest.middleware";
import {
  getAvailableChargersController,
  getAvailableStationsController,
  getAvailableTimeSlotsController,
  getNearbyAvailableStationsController,
} from "./availability.controller";
import {
  findAvailableChargersSchema,
  findAvailableStationsSchema,
  findAvailableTimeSlotsSchema,
  findNearbyAvailableStationsSchema,
} from "./availability.schema";

const router = Router();

/**
 * Get nearby stations with available chargers within a radius of a location
 * GET /api/availability/nearby?latitude=...&longitude=...&radiusKm=...&startTime=...&endTime=...
 */
router.get(
  "/nearby",
  requireAuth,
  validateRequest(findNearbyAvailableStationsSchema, "query"),
  asyncHandler(getNearbyAvailableStationsController),
);

/**
 * Get all stations that have at least 1 available charger for a requested time slot
 * GET /api/availability/stations?startTime=...&endTime=...&connectorType=...&powerLevel=...
 */
router.get(
  "/stations",
  requireAuth,
  validateRequest(findAvailableStationsSchema, "query"),
  asyncHandler(getAvailableStationsController),
);

/**
 * Get all available chargers at a station that do not have overlapping reservations
 * GET /api/availability/chargers?stationId=...&startTime=...&endTime=...&connectorType=...&powerLevel=...
 */
router.get(
  "/chargers",
  requireAuth,
  validateRequest(findAvailableChargersSchema, "query"),
  asyncHandler(getAvailableChargersController),
);

/**
 * Get available time slots for a charger on a specific date
 * GET /api/availability/slots?chargerId=...&date=...
 */
router.get(
  "/slots",
  requireAuth,
  validateRequest(findAvailableTimeSlotsSchema, "query"),
  asyncHandler(getAvailableTimeSlotsController),
);

export default router;
