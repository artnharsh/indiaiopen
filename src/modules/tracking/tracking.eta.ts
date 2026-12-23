import type { OrderStatus } from '../orders/orders.state-machine.js';

const EARTH_RADIUS_KM = 6371;
const AVERAGE_RIDER_SPEED_KMH = 24;

function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function haversineDistanceKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

export function travelSecondsForKm(distanceKm: number): number {
  const hours = distanceKm / AVERAGE_RIDER_SPEED_KMH;
  return Math.max(30, Math.round(hours * 3600));
}

export function computeOrderEtaSeconds(params: {
  status: OrderStatus;
  restaurantLat: number;
  restaurantLng: number;
  deliveryLat: number;
  deliveryLng: number;
  riderLat: number | null;
  riderLng: number | null;
  hasRider: boolean;
}): number {
  if (params.status === 'DELIVERED' || params.status === 'CANCELLED') {
    return 0;
  }

  const restaurantToCustomerKm = haversineDistanceKm(
    params.restaurantLat,
    params.restaurantLng,
    params.deliveryLat,
    params.deliveryLng,
  );
  const restaurantToCustomerSec = travelSecondsForKm(restaurantToCustomerKm);

  if (params.status === 'PLACED') {
    return 900 + restaurantToCustomerSec;
  }

  if (params.status === 'ACCEPTED') {
    return 600 + restaurantToCustomerSec;
  }

  if (params.status === 'READY') {
    if (params.hasRider && params.riderLat !== null && params.riderLng !== null) {
      const riderToRestKm = haversineDistanceKm(
        params.riderLat,
        params.riderLng,
        params.restaurantLat,
        params.restaurantLng,
      );
      return travelSecondsForKm(riderToRestKm) + 60 + restaurantToCustomerSec;
    }
    return 120 + restaurantToCustomerSec;
  }

  if (params.status === 'PICKED_UP') {
    if (params.riderLat !== null && params.riderLng !== null) {
      const riderToCustomerKm = haversineDistanceKm(
        params.riderLat,
        params.riderLng,
        params.deliveryLat,
        params.deliveryLng,
      );
      if (riderToCustomerKm < 0.03) {
        return 15;
      }
      return travelSecondsForKm(riderToCustomerKm);
    }
    return restaurantToCustomerSec;
  }

  return restaurantToCustomerSec;
}
