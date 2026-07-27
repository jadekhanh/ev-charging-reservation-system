import { Prisma } from "@prisma/client";
import prisma from "../config/prisma";

/**
 * Station record returned from a nearby geo search query
 */
export type NearbyStationRecord = {
  id: string;
  name: string;
  address: string;
  city: string;
  state: string;
  zipCode: string;
  latitude: Prisma.Decimal;
  longitude: Prisma.Decimal;
  distanceKm: number;
};

/**
 * Find stations within a radius using the Haversine formula
 * The Haversine formula calculates the shortest distance between two points on a sphere (Earth)
 * using their latitude and longitude coordinates, returning a straight-line distance in kilometers
 * 6371 is Earth's radius in km; LEAST/GREATEST keep acos input within [-1, 1] to avoid math errors
 */
export async function findStationsWithinRadius(
  latitude: number,
  longitude: number,
  radiusKm: number,
) {
  return prisma.$queryRaw<NearbyStationRecord[]>`
    SELECT
      s.id,
      s.name,
      s.address,
      s.city,
      s.state,
      s."zipCode",
      s.latitude,
      s.longitude,
      (
        6371 * acos(
          LEAST(1, GREATEST(-1,
            cos(radians(${latitude})) * cos(radians(s.latitude::double precision))
            * cos(radians(s.longitude::double precision) - radians(${longitude}))
            + sin(radians(${latitude})) * sin(radians(s.latitude::double precision))
          ))
        )
      ) AS "distanceKm"
    FROM "Station" s
    WHERE (
      6371 * acos(
        LEAST(1, GREATEST(-1,
          cos(radians(${latitude})) * cos(radians(s.latitude::double precision))
          * cos(radians(s.longitude::double precision) - radians(${longitude}))
          + sin(radians(${latitude})) * sin(radians(s.latitude::double precision))
        ))
      )
    ) <= ${radiusKm}
    ORDER BY "distanceKm" ASC
  `;
}
