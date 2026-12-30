import { type PrismaClient } from '@prisma/client';
import { hashToken } from './auth.js';
import {
  destinationForUser,
  dietAllows,
  haversineMinutes,
  type Diet,
} from './commerce.js';

type PlaceOrderError = {
  ok: false;
  status: 400 | 409 | 422;
  error: string;
};

type PlaceOrderSuccess = {
  ok: true;
  order_id: string;
  status: string;
  total: number;
  eta_minutes: number;
};

export type PlaceOrderResult = PlaceOrderError | PlaceOrderSuccess;

function canonicalSnapshot(items: Array<{ dish_id: string; quantity: number }>): string {
  return JSON.stringify(
    [...items].sort((a, b) => a.dish_id.localeCompare(b.dish_id)),
  );
}

export function cartMatchesSnapshot(
  snapshot: string,
  items: Array<{ dish_id: string; quantity: number }>,
): boolean {
  try {
    const parsed: unknown = JSON.parse(snapshot);
    if (
      !Array.isArray(parsed) ||
      !parsed.every((item) =>
        typeof item === 'object' &&
        item !== null &&
        'dish_id' in item &&
        typeof item.dish_id === 'string' &&
        'quantity' in item &&
        typeof item.quantity === 'number',
      )
    ) return false;
    return canonicalSnapshot(parsed) === canonicalSnapshot(items);
  } catch {
    return false;
  }
}

export async function placeOrder(
  prisma: PrismaClient,
  userId: string,
  confirmationId: string,
  extraConfirmation?: boolean,
): Promise<PlaceOrderResult> {
  const now = new Date();

  return prisma.$transaction(async (transaction) => {
    const confirmation = await transaction.orderConfirmation.findUnique({
      where: { tokenHash: hashToken(confirmationId) },
    });
    if (
      !confirmation ||
      confirmation.userId !== userId ||
      confirmation.consumedAt ||
      confirmation.expiresAt <= now
    ) {
      return { ok: false, status: 400, error: 'Invalid or expired confirmation_id' };
    }

    const user = await transaction.user.findUnique({
      where: { id: userId },
      include: { allergens: true },
    });
    if (!user) {
      return { ok: false, status: 400, error: 'Invalid or expired confirmation_id' };
    }

    const cart = await transaction.cart.findUnique({
      where: { userId },
      include: {
        items: {
          include: { dish: { include: { restaurant: true, allergens: true } } },
        },
      },
    });
    const items = cart?.items ?? [];
    if (!items.length) return { ok: false, status: 400, error: 'Cart is empty' };

    const snapshotItems = items.map((item) => ({
      dish_id: item.dish.id,
      quantity: item.quantity,
    }));
    if (!cartMatchesSnapshot(confirmation.cartSnapshot, snapshotItems)) {
      return { ok: false, status: 409, error: 'Cart changed after preview; preview again' };
    }

    const total = items.reduce((sum, item) => sum + item.dish.price * item.quantity, 0);
    if (user.budget && total > user.budget) {
      return { ok: false, status: 422, error: 'Cart total exceeds your budget' };
    }
    if (total > 2000 && extraConfirmation !== true) {
      return {
        ok: false,
        status: 409,
        error: 'Extra confirmation required for totals above ₹2,000',
      };
    }

    const allergens = new Set(user.allergens.map((entry) => entry.allergen));
    for (const item of items) {
      if (!dietAllows(user.diet as Diet, item.dish)) {
        return {
          ok: false,
          status: 422,
          error: `Dish ${item.dish.id} violates your diet preference`,
        };
      }
      const blocked = item.dish.allergens.find((entry) => allergens.has(entry.allergen));
      if (blocked) {
        return {
          ok: false,
          status: 422,
          error: `Dish ${item.dish.id} contains allergen: ${blocked.allergen}`,
        };
      }
      if (!item.dish.restaurant.isOpen) {
        return { ok: false, status: 409, error: 'Restaurant is closed' };
      }
    }

    const destination = await destinationForUser(
      transaction,
      user.city,
      user.address,
      user.latitude,
      user.longitude,
    );
    let etaMinutes = 0;
    for (const item of items) {
      const travel = haversineMinutes(
        item.dish.restaurant.lat,
        item.dish.restaurant.lng,
        destination.lat,
        destination.lng,
      );
      etaMinutes = Math.max(etaMinutes, travel + item.dish.prepMinutes);
    }

    const claimed = await transaction.orderConfirmation.updateMany({
      where: {
        id: confirmation.id,
        userId,
        consumedAt: null,
        expiresAt: { gt: now },
      },
      data: { consumedAt: now },
    });
    if (claimed.count !== 1) {
      return { ok: false, status: 400, error: 'Invalid or expired confirmation_id' };
    }

    const order = await transaction.order.create({
      data: {
        userId,
        status: 'PLACED',
        total,
        etaMinutes,
        nextStatusAt: new Date(Date.now() + 5000),
        items: {
          create: items.map((item) => ({
            dishId: item.dishId,
            name: item.dish.name,
            unitPrice: item.dish.price,
            quantity: item.quantity,
          })),
        },
      },
    });
    if (cart) {
      await transaction.cartItem.deleteMany({ where: { cartId: cart.id } });
    }

    return {
      ok: true,
      order_id: order.id,
      status: order.status,
      total,
      eta_minutes: etaMinutes,
    };
  });
}
