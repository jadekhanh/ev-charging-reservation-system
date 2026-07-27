/**
 * Availability service talks to database
 */
import {
  ChargerStatus,
  ConnectorType,
  PowerLevel,
  Reservation,
  ReservationStatus,
} from "@prisma/client";
import prisma from "../../config/prisma";
import { findStationsWithinRadius } from "../../utils/geo.utils";
import { hasOverlappingHold } from "../../utils/reservationHolds";

/**
 * Shared availability filter input
 */
type AvailabilityFilterInput = {
  connectorType?: ConnectorType;
  powerLevel?: PowerLevel;
};

/**
 * Available chargers input
 */
type AvailableChargersInput = AvailabilityFilterInput & {
  stationId: string;
  startTime: Date;
  endTime: Date;
};

/**
 * Available stations input
 */
type AvailableStationsInput = AvailabilityFilterInput & {
  startTime: Date;
  endTime: Date;
};

/**
 * Nearby available stations input
 */
type NearbyAvailableStationsInput = AvailabilityFilterInput & {
  latitude: number;
  longitude: number;
  radiusKm: number;
  startTime: Date;
  endTime: Date;
};

/**
 * Available time slots input
 */
type AvailableTimeSlotsInput = {
  chargerId: string;
  date: Date;
};

/**
 * Exclude chargers that have overlapping Redis reservation holds
 */
async function excludeChargersWithOverlappingHolds<T extends { id: string }>(
  chargers: T[],
  startTime: Date,
  endTime: Date,
) {
  const availableChargers = [];

  for (const charger of chargers) {
    const hasHold = await hasOverlappingHold(charger.id, startTime, endTime);

    if (!hasHold) {
      availableChargers.push(charger);
    }
  }

  return availableChargers;
}

/**
 * Build optional charger filter for connector type and power level
 */
function buildChargerFilter(data: AvailabilityFilterInput) {
  return {
    ...(data.connectorType ? { connectorType: data.connectorType } : {}),
    ...(data.powerLevel ? { powerLevel: data.powerLevel } : {}),
  };
}

/**
 * Get all available chargers at a station that do not have overlapping reservations or holds
 */
export async function getAvailableChargers(data: AvailableChargersInput) {
  const chargers = await prisma.charger.findMany({
    where: {
      stationId: data.stationId,
      status: ChargerStatus.AVAILABLE,
      ...buildChargerFilter(data),
      reservations: {
        none: {
          status: {
            not: ReservationStatus.CANCELLED,
          },
          startTime: {
            lt: data.endTime,
          },
          endTime: {
            gt: data.startTime,
          },
        },
      },
    },
    select: {
      id: true,
      stationId: true,
      connectorType: true,
      powerLevel: true,
      status: true,
    },
    orderBy: {
      stationId: "asc",
    },
  });

  return excludeChargersWithOverlappingHolds(
    chargers,
    data.startTime,
    data.endTime,
  );
}

/**
 * Get all stations that have at least 1 available charger for a requested time slot
 */
export async function getAvailableStations(data: AvailableStationsInput) {
  const stations = await prisma.station.findMany({
    where: {
      chargers: {
        some: {
          status: ChargerStatus.AVAILABLE,
          ...buildChargerFilter(data),
          reservations: {
            none: {
              status: {
                not: ReservationStatus.CANCELLED,
              },
              startTime: {
                lt: data.endTime,
              },
              endTime: {
                gt: data.startTime,
              },
            },
          },
        },
      },
    },
    include: {
      chargers: {
        where: {
          status: ChargerStatus.AVAILABLE,
          ...buildChargerFilter(data),
          reservations: {
            none: {
              status: {
                not: ReservationStatus.CANCELLED,
              },
              startTime: {
                lt: data.endTime,
              },
              endTime: {
                gt: data.startTime,
              },
            },
          },
        },
      },
    },
    orderBy: {
      name: "asc",
    },
  });

  const availableStations = [];

  for (const station of stations) {
    const availableChargers = await excludeChargersWithOverlappingHolds(
      station.chargers,
      data.startTime,
      data.endTime,
    );

    if (availableChargers.length > 0) {
      availableStations.push({
        ...station,
        chargers: availableChargers,
      });
    }
  }

  return availableStations;
}

/**
 * Get nearby stations with available chargers within a radius of a location
 */
export async function getNearbyAvailableStations(
  data: NearbyAvailableStationsInput,
) {
  const nearbyStations = await findStationsWithinRadius(
    data.latitude,
    data.longitude,
    data.radiusKm,
  );

  const availableStations = [];

  for (const station of nearbyStations) {
    const availableChargers = await getAvailableChargers({
      stationId: station.id,
      startTime: data.startTime,
      endTime: data.endTime,
      connectorType: data.connectorType,
      powerLevel: data.powerLevel,
    });

    if (availableChargers.length > 0) {
      availableStations.push({
        id: station.id,
        name: station.name,
        address: station.address,
        city: station.city,
        state: station.state,
        zipCode: station.zipCode,
        latitude: station.latitude,
        longitude: station.longitude,
        distanceKm: Number(station.distanceKm),
        chargers: availableChargers,
      });
    }
  }

  return availableStations;
}

/**
 * Get available time slots for a charger on a specific date
 */
export async function getAvailableTimeSlots(data: AvailableTimeSlotsInput) {
  const startOfDay = new Date(data.date);
  startOfDay.setHours(0, 0, 0, 0);

  const endOfDay = new Date(data.date);
  endOfDay.setHours(23, 59, 59, 999);

  const reservations = await prisma.reservation.findMany({
    where: {
      chargerId: data.chargerId,
      status: {
        not: ReservationStatus.CANCELLED,
      },
      startTime: {
        lt: endOfDay,
      },
      endTime: {
        gt: startOfDay,
      },
    },
    orderBy: {
      startTime: "asc",
    },
  });

  const slots: {
    startTime: Date;
    endTime: Date;
  }[] = [];
  const slotMinutes = 60;

  for (
    let current = new Date(startOfDay);
    current < endOfDay;
    current = new Date(current.getTime() + slotMinutes * 60 * 1000)
  ) {
    const slotStart = new Date(current);
    const slotEnd = new Date(current.getTime() + slotMinutes * 60 * 1000);

    const hasReservationOverlap = reservations.some(
      (reservation: Reservation) => {
        return (
          reservation.startTime < slotEnd && reservation.endTime > slotStart
        );
      },
    );

    if (hasReservationOverlap) {
      continue;
    }

    const hasHoldOverlap = await hasOverlappingHold(
      data.chargerId,
      slotStart,
      slotEnd,
    );

    if (!hasHoldOverlap) {
      slots.push({
        startTime: slotStart,
        endTime: slotEnd,
      });
    }
  }

  return slots;
}
