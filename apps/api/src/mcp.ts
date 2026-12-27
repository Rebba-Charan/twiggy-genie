import type { FastifyInstance, FastifyRequest } from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import * as z from 'zod/v4';
import type { PrismaClient } from '@prisma/client';
import { createToken, hashToken } from './auth.js';
import {
  destinationForUser,
  dietAllows,
  getMealPeriod,
  haversineMinutes,
  isMealMatch,
  isOpenAt,
  sanitizeDescription,
  summarizePastOrders,
  type Diet,
  type MealPeriod,
} from './commerce.js';

function textResult(value: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
    structuredContent: { result: value },
  };
}

const toolErrorSchema = z.object({ error: z.string() }).passthrough();
const restaurantSchema = z.object({
  id: z.string(),
  name: z.string(),
  cuisine: z.string(),
  rating: z.number(),
  price_band: z.number(),
  is_open: z.boolean(),
  eta_minutes: z.number(),
  description: z.string(),
});
const dishSchema = z.object({
  id: z.string(),
  name: z.string(),
  veg_type: z.string(),
  jain_friendly: z.boolean(),
  spice_level: z.number(),
  allergens: z.array(z.string()),
  price: z.number(),
  prep_minutes: z.number(),
  rating: z.number(),
});

export function registerMcp(app: FastifyInstance, prisma: PrismaClient) {
  async function getUser(request: FastifyRequest) {
    const authorization = request.headers.authorization;
    const token = authorization?.startsWith('Bearer ')
      ? authorization.slice('Bearer '.length).trim()
      : '';
    if (!token) return null;
    return prisma.user.findUnique({
      where: { tokenHash: hashToken(token) },
      include: { allergens: true, cart: { include: { items: { include: { dish: true } } } } },
    });
  }

  app.post('/mcp', async (request, reply) => {
    const user = await getUser(request);
    if (!user) {
      return reply.status(401).send({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Unauthorized: missing or invalid bearer token' },
        id: null,
      });
    }

    const server = new McpServer(
      { name: 'twiggy-genie-commerce', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );

    server.registerTool('search_restaurants', {
      description: 'Search open restaurants in the user city with cuisine, diet, price, rating, and ETA filters',
      outputSchema: { result: z.array(restaurantSchema) },
      inputSchema: {
        cuisine: z.string().optional(),
        dish_terms: z.array(z.string().min(1)).max(5).optional(),
        max_price: z.number().positive().optional(),
        min_rating: z.number().min(0).max(5).optional(),
        max_eta: z.number().positive().optional(),
      },
    }, async ({ cuisine, dish_terms, max_price, min_rating, max_eta }) => {
      const destination = await destinationForUser(
        prisma,
        user.city,
        user.address,
        user.latitude,
        user.longitude,
      );
      const restaurants = await prisma.restaurant.findMany({
        where: {
          city: user.city,
          isOpen: true,
          cuisine: cuisine || undefined,
          rating: min_rating ? { gte: min_rating } : undefined,
        },
        include: { dishes: { include: { allergens: true } } },
      });
      const allergens = new Set(user.allergens.map((entry) => entry.allergen));
      const diet = user.diet as Diet;
      const results = restaurants
        .map((restaurant) => {
          const travel = haversineMinutes(
            restaurant.lat,
            restaurant.lng,
            destination.lat,
            destination.lng,
          );
          const matching = restaurant.dishes.filter((dish) =>
            dietAllows(diet, dish) &&
            (!dish_terms || dish_terms.every((term) =>
              dish.name.toLowerCase().includes(term.toLowerCase()),
            )) &&
            dish.allergens.every((entry) => !allergens.has(entry.allergen)) &&
            (!max_price || dish.price <= max_price) &&
            (!user.budget || dish.price <= user.budget),
          );
          const prep = matching.length
            ? Math.min(...matching.map((dish) => dish.prepMinutes))
            : 20;
          return {
            id: restaurant.id,
            name: restaurant.name,
            cuisine: restaurant.cuisine,
            rating: restaurant.rating,
            price_band: restaurant.priceBand,
            is_open: restaurant.isOpen,
            eta_minutes: travel + prep,
            matching_dishes: matching.length,
            description: sanitizeDescription(restaurant.description),
          };
        })
        .filter((restaurant) =>
          restaurant.matching_dishes > 0 && (!max_eta || restaurant.eta_minutes <= max_eta),
        )
        .sort((a, b) => b.rating - a.rating);
      return textResult(results.map(({ matching_dishes: _matchingDishes, ...restaurant }) => restaurant));
    });

    server.registerTool('suggest_meals', {
      description: 'Suggest safe dishes for the current India-time meal period from restaurants open now',
      outputSchema: {
        result: z.object({
          meal_period: z.enum(['breakfast', 'lunch', 'snacks', 'dinner', 'late_night']),
          timezone: z.literal('Asia/Kolkata'),
          suggestions: z.array(z.object({
            dish_id: z.string(),
            dish_name: z.string(),
            restaurant_id: z.string(),
            restaurant_name: z.string(),
            cuisine: z.string(),
            price: z.number(),
            eta_minutes: z.number(),
            meal_match: z.boolean(),
          })),
        }),
      },
      inputSchema: {
        meal_period: z.enum(['breakfast', 'lunch', 'snacks', 'dinner', 'late_night']).optional()
          .describe('Optional requested meal period; defaults to the current time in India'),
      },
    }, async ({ meal_period }) => {
      const now = new Date();
      const period: MealPeriod = meal_period ?? getMealPeriod(now);
      const destination = await destinationForUser(
        prisma,
        user.city,
        user.address,
        user.latitude,
        user.longitude,
      );
      const restaurants = await prisma.restaurant.findMany({
        where: { city: user.city, isOpen: true },
        include: { dishes: { include: { allergens: true } } },
      });
      const allergens = new Set(user.allergens.map((entry) => entry.allergen));
      const candidates = restaurants.flatMap((restaurant) => {
        if (!isOpenAt(restaurant.openHours, now)) return [];
        const travelMinutes = haversineMinutes(
          restaurant.lat,
          restaurant.lng,
          destination.lat,
          destination.lng,
        );
        return restaurant.dishes
          .filter((dish) =>
            dietAllows(user.diet as Diet, dish) &&
            dish.allergens.every((entry) => !allergens.has(entry.allergen)) &&
            (!user.budget || dish.price <= user.budget),
          )
          .map((dish) => ({
            dish_id: dish.id,
            dish_name: dish.name,
            restaurant_id: restaurant.id,
            restaurant_name: restaurant.name,
            cuisine: restaurant.cuisine,
            price: dish.price,
            eta_minutes: travelMinutes + dish.prepMinutes,
            meal_match: isMealMatch(dish.name, period),
            dish_rating: dish.rating,
            restaurant_rating: restaurant.rating,
          }));
      });
      const mealMatches = candidates.some((candidate) => candidate.meal_match);
      const suggestions = candidates
        .filter((candidate) => !mealMatches || candidate.meal_match)
        .sort((a, b) =>
          b.dish_rating - a.dish_rating ||
          b.restaurant_rating - a.restaurant_rating ||
          a.eta_minutes - b.eta_minutes ||
          a.dish_name.localeCompare(b.dish_name),
        )
        .slice(0, 5)
        .map(({ dish_rating: _dishRating, restaurant_rating: _restaurantRating, ...dish }) => dish);
      return textResult({
        meal_period: period,
        timezone: 'Asia/Kolkata',
        suggestions,
      });
    });

    server.registerTool('get_menu', {
      description: 'Get a sanitized, diet- and allergen-safe menu for a restaurant',
      outputSchema: {
        result: z.union([
          toolErrorSchema,
          z.object({
            id: z.string(),
            name: z.string(),
            cuisine: z.string(),
            description: z.string(),
            is_open: z.boolean(),
            dishes: z.array(dishSchema),
          }),
        ]),
      },
      inputSchema: {
        restaurant_id: z.string().describe('Restaurant ID, for example R001'),
      },
    }, async ({ restaurant_id }) => {
      const restaurant = await prisma.restaurant.findUnique({
        where: { id: restaurant_id },
        include: { dishes: { include: { allergens: true }, orderBy: { rating: 'desc' } } },
      });
      if (!restaurant) return textResult({ error: 'Restaurant not found' });
      if (!restaurant.isOpen) return textResult({ error: 'Restaurant is closed', restaurant_id });
      const allergens = new Set(user.allergens.map((entry) => entry.allergen));
      const diet = user.diet as Diet;
      const dishes = restaurant.dishes
        .filter((dish) => dietAllows(diet, dish))
        .filter((dish) => dish.allergens.every((entry) => !allergens.has(entry.allergen)))
        .filter((dish) => !user.budget || dish.price <= user.budget)
        .map((dish) => ({
          id: dish.id,
          name: dish.name,
          veg_type: dish.vegType,
          jain_friendly: dish.jainFriendly,
          spice_level: dish.spiceLevel,
          allergens: dish.allergens.map((entry) => entry.allergen),
          price: dish.price,
          prep_minutes: dish.prepMinutes,
          rating: dish.rating,
        }));
      return textResult({
        id: restaurant.id,
        name: restaurant.name,
        cuisine: restaurant.cuisine,
        description: sanitizeDescription(restaurant.description),
        is_open: restaurant.isOpen,
        dishes,
      });
    });

    server.registerTool('add_to_cart', {
      description: 'Add a dish to the cart only if it is open and safe for the user diet and allergens',
      outputSchema: {
        result: z.union([
          toolErrorSchema,
          z.object({ ok: z.literal(true), dish_id: z.string(), quantity: z.number() }),
        ]),
      },
      inputSchema: {
        dish_id: z.string(),
        quantity: z.number().int().positive().max(50).default(1),
      },
    }, async ({ dish_id, quantity }) => {
      const dish = await prisma.dish.findUnique({
        where: { id: dish_id },
        include: { allergens: true, restaurant: true },
      });
      if (!dish) return textResult({ error: 'Dish not found' });
      if (!dish.restaurant.isOpen) return textResult({ error: 'Restaurant is closed' });
      if (!dietAllows(user.diet as Diet, dish)) {
        return textResult({ error: 'Dish violates your diet preference' });
      }
      const blocked = dish.allergens.find((entry) =>
        user.allergens.some((allergen) => allergen.allergen === entry.allergen),
      );
      if (blocked) return textResult({ error: `Dish contains allergen: ${blocked.allergen}` });
      if (user.budget && dish.price * quantity > user.budget) {
        return textResult({ error: 'Dish quantity exceeds your budget' });
      }

      const cart = await prisma.cart.upsert({
        where: { userId: user.id },
        update: {},
        create: { userId: user.id },
      });
      await prisma.cartItem.upsert({
        where: { cartId_dishId: { cartId: cart.id, dishId: dish_id } },
        update: { quantity: { increment: quantity } },
        create: { cartId: cart.id, dishId: dish_id, quantity },
      });
      return textResult({ ok: true, dish_id, quantity });
    });

    server.registerTool('edit_cart', {
      description: 'Set a cart dish to an exact quantity, or remove it with quantity zero',
      outputSchema: {
        result: z.union([
          toolErrorSchema,
          z.object({ ok: z.literal(true), dish_id: z.string(), quantity: z.number() }),
        ]),
      },
      inputSchema: {
        dish_id: z.string(),
        quantity: z.number().int().min(0).max(50),
      },
    }, async ({ dish_id, quantity }) => {
      const cart = await prisma.cart.upsert({
        where: { userId: user.id },
        update: {},
        create: { userId: user.id },
      });
      const existing = await prisma.cartItem.findUnique({
        where: { cartId_dishId: { cartId: cart.id, dishId: dish_id } },
      });
      if (quantity === 0) {
        if (existing) await prisma.cartItem.delete({ where: { id: existing.id } });
        return textResult({ ok: true, dish_id, quantity: 0 });
      }

      const dish = await prisma.dish.findUnique({
        where: { id: dish_id },
        include: { allergens: true, restaurant: true },
      });
      if (!dish) return textResult({ error: 'Dish not found' });
      if (!dish.restaurant.isOpen) return textResult({ error: 'Restaurant is closed' });
      if (!dietAllows(user.diet as Diet, dish)) {
        return textResult({ error: 'Dish violates your diet preference' });
      }
      const blocked = dish.allergens.find((entry) =>
        user.allergens.some((allergen) => allergen.allergen === entry.allergen),
      );
      if (blocked) return textResult({ error: `Dish contains allergen: ${blocked.allergen}` });

      const current = await prisma.cartItem.findMany({
        where: { cartId: cart.id },
        include: { dish: true },
      });
      const updatedTotal = current.reduce(
        (sum, item) =>
          sum + (item.dishId === dish_id ? 0 : item.dish.price * item.quantity),
        dish.price * quantity,
      );
      if (user.budget && updatedTotal > user.budget) {
        return textResult({ error: 'Cart total exceeds your budget' });
      }
      await prisma.cartItem.upsert({
        where: { cartId_dishId: { cartId: cart.id, dishId: dish_id } },
        update: { quantity },
        create: { cartId: cart.id, dishId: dish_id, quantity },
      });
      return textResult({ ok: true, dish_id, quantity });
    });

    server.registerTool('view_cart', {
      description: 'View the current cart and total',
      outputSchema: {
        result: z.object({
          items: z.array(z.object({
            dish_id: z.string(),
            restaurant_id: z.string(),
            name: z.string(),
            quantity: z.number(),
            unit_price: z.number(),
            subtotal: z.number(),
          })),
          total: z.number(),
        }),
      },
      inputSchema: {},
    }, async () => {
      const cart = await prisma.cart.findUnique({
        where: { userId: user.id },
        include: { items: { include: { dish: true } } },
      });
      const items = cart?.items ?? [];
      const result = {
        items: items.map((item) => ({
          dish_id: item.dish.id,
          restaurant_id: item.dish.restaurantId,
          name: item.dish.name,
          quantity: item.quantity,
          unit_price: item.dish.price,
          subtotal: item.dish.price * item.quantity,
        })),
        total: items.reduce((sum, item) => sum + item.dish.price * item.quantity, 0),
      };
      return textResult(result);
    });

    server.registerTool('preview_order', {
      description: 'Generate a 10-minute confirmation ID and preview total, ETA, and extra confirmation need',
      outputSchema: {
        result: z.union([
          toolErrorSchema,
          z.object({
            confirmation_id: z.string(),
            expires_in_seconds: z.number(),
            extra_confirmation_required: z.boolean(),
            total: z.number(),
            eta_minutes: z.number(),
            items: z.array(z.object({
              dish_id: z.string(),
              name: z.string(),
              quantity: z.number(),
              subtotal: z.number(),
            })),
          }),
        ]),
      },
      inputSchema: {},
    }, async () => {
      const cart = await prisma.cart.findUnique({
        where: { userId: user.id },
        include: {
          items: {
            include: { dish: { include: { restaurant: true, allergens: true } } },
          },
        },
      });
      const items = cart?.items ?? [];
      if (!items.length) return textResult({ error: 'Cart is empty' });
      const allergens = new Set(user.allergens.map((entry) => entry.allergen));
      for (const item of items) {
        if (!item.dish.restaurant.isOpen) return textResult({ error: 'Restaurant is closed' });
        if (!dietAllows(user.diet as Diet, item.dish)) {
          return textResult({ error: `Dish ${item.dish.id} violates your diet preference` });
        }
        const blocked = item.dish.allergens.find((entry) => allergens.has(entry.allergen));
        if (blocked) return textResult({ error: `Dish ${item.dish.id} contains allergen: ${blocked.allergen}` });
      }
      const total = items.reduce((sum, item) => sum + item.dish.price * item.quantity, 0);
      if (user.budget && total > user.budget) {
        return textResult({ error: 'Cart total exceeds your budget' });
      }
      const confirmationId = createToken();
      const snapshot = JSON.stringify(items
        .map((item) => ({ dish_id: item.dish.id, quantity: item.quantity }))
        .sort((a, b) => a.dish_id.localeCompare(b.dish_id)));
      await prisma.orderConfirmation.create({
        data: {
          tokenHash: hashToken(confirmationId),
          userId: user.id,
          cartSnapshot: snapshot,
          expiresAt: new Date(Date.now() + 10 * 60 * 1000),
        },
      });
      const destination = await destinationForUser(
        prisma,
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
      return textResult({
        confirmation_id: confirmationId,
        expires_in_seconds: 600,
        extra_confirmation_required: total > 2000,
        total,
        eta_minutes: etaMinutes,
        items: items.map((item) => ({
          dish_id: item.dish.id,
          name: item.dish.name,
          quantity: item.quantity,
          subtotal: item.dish.price * item.quantity,
        })),
      });
    });

    server.registerTool('place_order', {
      description: 'Place an order only with an unexpired preview confirmation ID',
      outputSchema: {
        result: z.union([
          toolErrorSchema,
          z.object({
            order_id: z.string(),
            status: z.string(),
            total: z.number(),
            eta_minutes: z.number(),
          }),
        ]),
      },
      inputSchema: {
        confirmation_id: z.string(),
        extra_confirmation: z.boolean().optional(),
      },
    }, async ({ confirmation_id, extra_confirmation }) => {
      const confirmation = await prisma.orderConfirmation.findUnique({
        where: { tokenHash: hashToken(confirmation_id) },
      });
      if (
        !confirmation ||
        confirmation.userId !== user.id ||
        confirmation.consumedAt ||
        confirmation.expiresAt <= new Date()
      ) {
        return textResult({ error: 'Invalid or expired confirmation_id' });
      }
      const cart = await prisma.cart.findUnique({
        where: { userId: user.id },
        include: { items: { include: { dish: { include: { restaurant: true, allergens: true } } } } },
      });
      const items = cart?.items ?? [];
      if (!items.length) return textResult({ error: 'Cart is empty' });
      const snapshot = JSON.stringify(items
        .map((item) => ({ dish_id: item.dish.id, quantity: item.quantity }))
        .sort((a, b) => a.dish_id.localeCompare(b.dish_id)));
      if (snapshot !== confirmation.cartSnapshot) {
        return textResult({ error: 'Cart changed after preview; preview again' });
      }
      const total = items.reduce((sum, item) => sum + item.dish.price * item.quantity, 0);
      if (total > 2000 && extra_confirmation !== true) {
        return textResult({ error: 'Extra confirmation required for totals above ₹2,000' });
      }
      const destination = await destinationForUser(
        prisma,
        user.city,
        user.address,
        user.latitude,
        user.longitude,
      );
      let etaMinutes = 0;
      for (const item of items) {
        if (!item.dish.restaurant.isOpen) return textResult({ error: 'Restaurant is closed' });
        etaMinutes = Math.max(
          etaMinutes,
          haversineMinutes(
            item.dish.restaurant.lat,
            item.dish.restaurant.lng,
            destination.lat,
            destination.lng,
          ) + item.dish.prepMinutes,
        );
      }
      const order = await prisma.order.create({
        data: {
          userId: user.id,
          status: 'PLACED',
          total,
          etaMinutes,
          items: {
            create: items.map((item) => ({
              dishId: item.dish.id,
              name: item.dish.name,
              unitPrice: item.dish.price,
              quantity: item.quantity,
            })),
          },
        },
      });
      await prisma.orderConfirmation.update({
        where: { id: confirmation.id },
        data: { consumedAt: new Date() },
      });
      await prisma.cartItem.deleteMany({ where: { cartId: cart!.id } });
      void (async () => {
        const stages = ['ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const;
        for (const stage of stages) {
          await new Promise((resolve) => setTimeout(resolve, 5000));
          const latest = await prisma.order.findUnique({ where: { id: order.id } });
          if (!latest || latest.status === 'CANCELLED' || latest.status === 'DELIVERED') return;
          await prisma.order.update({ where: { id: order.id }, data: { status: stage } });
        }
      })();
      return textResult({
        order_id: order.id,
        status: order.status,
        total,
        eta_minutes: etaMinutes,
      });
    });

    server.registerTool('track_order', {
      description: 'Track an order owned by the authenticated user',
      outputSchema: {
        result: z.union([
          toolErrorSchema,
          z.object({
            order_id: z.string(),
            status: z.string(),
            total: z.number(),
            eta_minutes: z.number(),
            items: z.array(z.object({
              dish_id: z.string(),
              name: z.string(),
              quantity: z.number(),
              subtotal: z.number(),
            })),
          }),
        ]),
      },
      inputSchema: { order_id: z.string() },
    }, async ({ order_id }) => {
      const order = await prisma.order.findFirst({
        where: { id: order_id, userId: user.id },
        include: { items: true },
      });
      if (!order) return textResult({ error: 'Order not found' });
      return textResult({
        order_id: order.id,
        status: order.status,
        total: order.total,
        eta_minutes: order.etaMinutes,
        items: order.items.map((item) => ({
          dish_id: item.dishId,
          name: item.name,
          quantity: item.quantity,
          subtotal: item.unitPrice * item.quantity,
        })),
      });
    });

    server.registerTool('get_order_preferences', {
      description: 'Summarize this user’s most frequently ordered dishes from their recent orders',
      outputSchema: {
        result: z.object({
          orders_considered: z.number(),
          preferences: z.array(z.object({
            dish_name: z.string(),
            restaurant_name: z.string(),
            order_count: z.number(),
            last_ordered: z.string(),
          })),
        }),
      },
      inputSchema: {
        restaurant_name: z.string().min(1).optional()
          .describe('Optional restaurant name to filter the user’s order history'),
      },
    }, async ({ restaurant_name }) => {
      const orders = await prisma.order.findMany({
        where: { userId: user.id },
        orderBy: { createdAt: 'desc' },
        take: 100,
        include: {
          items: {
            include: { dish: { include: { restaurant: true } } },
          },
        },
      });
      return textResult(summarizePastOrders(
        orders.map((order) => ({
          createdAt: order.createdAt,
          items: order.items.map((item) => ({
            dishId: item.dishId,
            name: item.name,
            restaurantId: item.dish.restaurantId,
            restaurantName: item.dish.restaurant.name,
          })),
        })),
        restaurant_name,
      ));
    });

    server.registerTool('cancel_order', {
      description: 'Cancel an active order owned by the authenticated user',
      outputSchema: {
        result: z.union([
          toolErrorSchema,
          z.object({ order_id: z.string(), status: z.literal('CANCELLED') }),
        ]),
      },
      inputSchema: { order_id: z.string() },
    }, async ({ order_id }) => {
      const order = await prisma.order.findFirst({ where: { id: order_id, userId: user.id } });
      if (!order) return textResult({ error: 'Order not found' });
      if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
        return textResult({ error: `Order cannot be cancelled from ${order.status}` });
      }
      await prisma.order.update({ where: { id: order.id }, data: { status: 'CANCELLED' } });
      return textResult({ order_id: order.id, status: 'CANCELLED' });
    });

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await server.connect(transport);
    await transport.handleRequest(request.raw, reply.raw, request.body);
  });

  app.get('/mcp', async (_request, reply) => {
    return reply.status(405).send({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed. Use POST /mcp.' },
      id: null,
    });
  });

  app.delete('/mcp', async (_request, reply) => {
    return reply.status(405).send({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed. Use POST /mcp.' },
      id: null,
    });
  });
}
