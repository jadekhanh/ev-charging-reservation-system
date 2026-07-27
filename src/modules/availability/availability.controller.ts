/**
 * Availability controller handles HTTP requests/responses for availability routes
 */
import { ConnectorType, PowerLevel } from "@prisma/client";
import { Request, Response } from "express";
import {
  getAvailableChargers,
  getAvailableStations,
  getAvailableTimeSlots,
  getNearbyAvailableStations,
} from "./availability.service";

/**
 * Get all available chargers at a station that do not have overlapping reservations
 * GET /api/availability/chargers?stationId=...&startTime=...&endTime=...
 */
export async function getAvailableChargersController(
  req: Request,
  res: Response,
) {
  const chargers = await getAvailableChargers({
    stationId: req.query.stationId as string,
    startTime: new Date(req.query.startTime as string),
    endTime: new Date(req.query.endTime as string),
    connectorType: req.query.connectorType as ConnectorType | undefined,
    powerLevel: req.query.powerLevel as PowerLevel | undefined,
  });

  return res.status(200).json({
    success: true,
    data: chargers,
  });
}

/**
 * Get available time slots for a charger on a specific date
 * GET /api/availability/slots?chargerId=...&date=...
 */
export async function getAvailableTimeSlotsController(
  req: Request,
  res: Response,
) {
  const slots = await getAvailableTimeSlots({
    chargerId: req.query.chargerId as string,
    date: new Date(req.query.date as string),
  });

  return res.status(200).json({
    success: true,
    data: slots,
  });
}

/**
 * Get all stations that have at least 1 available charger for a requested time slot
 * GET /api/availability/stations?startTime=...&endTime=...
 */
export async function getAvailableStationsController(
  req: Request,
  res: Response,
) {
  const stations = await getAvailableStations({
    startTime: new Date(req.query.startTime as string),
    endTime: new Date(req.query.endTime as string),
    connectorType: req.query.connectorType as ConnectorType | undefined,
    powerLevel: req.query.powerLevel as PowerLevel | undefined,
  });

  return res.status(200).json({
    success: true,
    data: stations,
  });
}

/**
 * Get nearby stations with available chargers within a radius of a location
 * GET /api/availability/nearby?latitude=...&longitude=...&radiusKm=...&startTime=...&endTime=...
 */
export async function getNearbyAvailableStationsController(
  req: Request,
  res: Response,
) {
  const stations = await getNearbyAvailableStations({
    latitude: Number(req.query.latitude),
    longitude: Number(req.query.longitude),
    radiusKm: Number(req.query.radiusKm ?? 10),
    startTime: new Date(req.query.startTime as string),
    endTime: new Date(req.query.endTime as string),
    connectorType: req.query.connectorType as ConnectorType | undefined,
    powerLevel: req.query.powerLevel as PowerLevel | undefined,
  });

  return res.status(200).json({
    success: true,
    data: stations,
  });
}
