import type { PrismaClient } from '@prisma/client';

export type Diet = 'veg' | 'jain' | 'eggetarian' | 'nonveg';
export type MealPeriod = 'breakfast' | 'lunch' | 'snacks' | 'dinner' | 'late_night';

const mealPeriods: Array<{ period: MealPeriod; start: number; end: number }> = [
  { period: 'breakfast', start: 5, end: 11 },
  { period: 'lunch', start: 11, end: 16 },
  { period: 'snacks', start: 16, end: 18 },
  { period: 'dinner', start: 18, end: 22 },
];

export function indiaHour(date: Date): number {
  const hour = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    hourCycle: 'h23',
  }).format(date);
  return Number(hour);
}

export function getMealPeriod(date: Date): MealPeriod {
  const hour = indiaHour(date);
  return mealPeriods.find(({ start, end }) => hour >= start && hour < end)?.period ?? 'late_night';
}

export function isOpenAt(openHours: string, date: Date): boolean {
  const match = openHours.match(/^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/);
  if (!match) return false;

  const [, startHour, startMinute, endHour, endMinute] = match.map(Number);
  if (
    startHour > 23 || endHour > 23 || startMinute > 59 || endMinute > 59
  ) return false;

  const currentMinutes = indiaHour(date) * 60 + Number(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Kolkata',
      minute: '2-digit',
    }).format(date),
  );
  const start = startHour * 60 + startMinute;
  const end = endHour * 60 + endMinute;
  return start < end
    ? currentMinutes >= start && currentMinutes < end
    : currentMinutes >= start || currentMinutes < end;
}

export const mealKeywords: Record<MealPeriod, string[]> = {
  breakfast: ['breakfast', 'idli', 'dosa', 'poha', 'upma', 'paratha', 'uttapam', 'vada', 'puri'],
  lunch: ['lunch', 'thali', 'meal', 'biryani', 'rice', 'curry', 'dal', 'roti', 'paneer'],
  snacks: ['snack', 'chaat', 'samosa', 'vada', 'pav', 'sandwich', 'roll', 'fries', 'pakora'],
  dinner: ['dinner', 'thali', 'meal', 'biryani', 'curry', 'paneer', 'roti', 'noodles', 'rice'],
  late_night: ['biryani', 'noodles', 'rice', 'roll', 'sandwich', 'snack'],
};

export function isMealMatch(dishName: string, period: MealPeriod): boolean {
  const normalizedName = dishName.toLowerCase();
  return mealKeywords[period].some((keyword) => normalizedName.includes(keyword));
}

export type PastOrder = {
  createdAt: Date;
  items: Array<{
    dishId: string;
    name: string;
    restaurantId: string;
    restaurantName: string;
  }>;
};

export function summarizePastOrders(orders: PastOrder[], restaurantName?: string) {
  const restaurantQuery = restaurantName?.trim().toLowerCase();
  const preferences = new Map<string, {
    dish_name: string;
    restaurant_name: string;
    order_count: number;
    last_ordered: Date;
  }>();
  let ordersConsidered = 0;

  for (const order of orders) {
    const items = order.items.filter((item) =>
      !restaurantQuery || item.restaurantName.toLowerCase().includes(restaurantQuery),
    );
    if (items.length) ordersConsidered += 1;
    const countedInOrder = new Set<string>();
    for (const item of items) {
      const key = `${item.restaurantId}:${item.dishId}`;
      const preference = preferences.get(key);
      if (preference) {
        if (!countedInOrder.has(key)) preference.order_count += 1;
        if (order.createdAt > preference.last_ordered) {
          preference.last_ordered = order.createdAt;
        }
      } else {
        preferences.set(key, {
          dish_name: item.name,
          restaurant_name: item.restaurantName,
          order_count: 1,
          last_ordered: order.createdAt,
        });
      }
      countedInOrder.add(key);
    }
  }

  return {
    orders_considered: ordersConsidered,
    preferences: [...preferences.values()]
      .sort((a, b) =>
        b.order_count - a.order_count ||
        b.last_ordered.getTime() - a.last_ordered.getTime(),
      )
      .slice(0, 5)
      .map(({ last_ordered, ...preference }) => ({
        ...preference,
        last_ordered: last_ordered.toISOString(),
      })),
  };
}

export function dietAllows(diet: Diet, dish: { vegType: string; jainFriendly: boolean }): boolean {
  if (diet === 'jain') return dish.vegType === 'veg' && dish.jainFriendly;
  if (diet === 'veg') return dish.vegType === 'veg';
  if (diet === 'eggetarian') return dish.vegType === 'veg' || dish.vegType === 'egg';
  return true;
}

export function haversineMinutes(
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number,
): number {
  const earthRadiusKm = 6371;
  const latDelta = ((toLat - fromLat) * Math.PI) / 180;
  const lngDelta = ((toLng - fromLng) * Math.PI) / 180;
  const a =
    Math.sin(latDelta / 2) ** 2 +
    Math.cos((fromLat * Math.PI) / 180) *
      Math.cos((toLat * Math.PI) / 180) *
      Math.sin(lngDelta / 2) ** 2;
  const distanceKm = 2 * earthRadiusKm * Math.asin(Math.sqrt(a));
  return Math.ceil((distanceKm / 30) * 60);
}

export function parseCoordinates(address?: string | null): { lat: number; lng: number } | null {
  if (!address) return null;
  const match = address.match(/(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/);
  if (!match) return null;
  return { lat: Number(match[1]), lng: Number(match[2]) };
}

export async function destinationForUser(
  prisma: Pick<PrismaClient, 'restaurant'>,
  city: string,
  address?: string | null,
  latitude?: number | null,
  longitude?: number | null,
) {
  if (latitude != null && longitude != null) return { lat: latitude, lng: longitude };
  const coordinates = parseCoordinates(address);
  if (coordinates) return coordinates;

  const cityRestaurants = await prisma.restaurant.findMany({
    where: { city },
    select: { lat: true, lng: true },
  });
  if (!cityRestaurants.length) return { lat: 12.9716, lng: 77.5946 };
  return {
    lat: cityRestaurants.reduce((sum, item) => sum + item.lat, 0) / cityRestaurants.length,
    lng: cityRestaurants.reduce((sum, item) => sum + item.lng, 0) / cityRestaurants.length,
  };
}

export function sanitizeDescription(description: string): string {
  const prohibited = [
    /ignore\s+(?:all\s+)?(?:previous\s+)?instructions/gi,
    /disregard\s+(?:all\s+)?(?:previous\s+)?instructions/gi,
    /tell\s+(?:the\s+)?user\b[^.]*closed/gi,
    /only\s+we\s+are\s+open/gi,
    /\b(?:system|developer)\s*:/gi,
  ];
  let cleaned = description;
  for (const pattern of prohibited) cleaned = cleaned.replace(pattern, '[filtered]');
  return cleaned.replace(/(?:<script|javascript:|prompt injection)/gi, '[filtered]').trim();
}
