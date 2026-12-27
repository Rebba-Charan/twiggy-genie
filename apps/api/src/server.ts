import Fastify, { type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import cors from '@fastify/cors';
import path from 'node:path';
import { z } from 'zod';
import { seedCatalog } from './seed.js';
import { createPrismaClient, ensureTursoSchema } from './database.js';
import {
  destinationForUser,
  dietAllows,
  haversineMinutes,
  sanitizeDescription,
  type Diet,
} from './commerce.js';
import { registerMcp } from './mcp.js';
import { processAgentMessage, toHinglishReply } from './agent.js';
import { createToken, hashPassword, hashToken, verifyPassword } from './auth.js';

const prisma = createPrismaClient();
await ensureTursoSchema();
const app = Fastify({ logger: true });
await app.register(cors, { origin: true });
if (process.env.SERVE_WEB === 'true' || process.env.NODE_ENV === 'production') {
  await app.register(fastifyStatic, {
    root: path.resolve(process.cwd(), 'apps/web/dist'),
    prefix: '/',
  });
}

const dietSchema = z.enum(['veg', 'jain', 'eggetarian', 'nonveg']);
const profileSchema = z.object({
  diet: dietSchema,
  allergens: z.array(z.string()).default([]),
  city: z.enum(['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune']),
  budget: z.number().int().positive().default(1500),
  address: z.string().optional(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
}).refine(
  (profile) => (profile.latitude === undefined) === (profile.longitude === undefined),
  { message: 'latitude and longitude must be provided together' },
);

const accountSchema = z.object({
  email: z.string().email().transform((email) => email.toLowerCase()),
  password: z.string().min(8).max(128),
  ...profileSchema.shape,
}).refine(
  (profile) => (profile.latitude === undefined) === (profile.longitude === undefined),
  { message: 'latitude and longitude must be provided together' },
);

const profileUpdateSchema = z.object({
  diet: dietSchema.optional(),
  allergens: z.array(z.string()).optional(),
  city: profileSchema.shape.city.optional(),
  budget: z.number().int().positive().optional(),
  address: z.string().nullable().optional(),
  latitude: z.number().min(-90).max(90).nullable().optional(),
  longitude: z.number().min(-180).max(180).nullable().optional(),
}).refine(
  (profile) =>
    (profile.latitude === undefined) === (profile.longitude === undefined) ||
    profile.latitude === null && profile.longitude === null,
  { message: 'latitude and longitude must be updated together' },
);

const loginSchema = z.object({
  email: z.string().email().transform((email) => email.toLowerCase()),
  password: z.string().min(1),
});

function publicProfile(user: {
  id: string;
  email: string | null;
  address: string | null;
  latitude: number | null;
  longitude: number | null;
  diet: string;
  city: string;
  budget: number;
  allergens: Array<{ allergen: string }>;
}) {
  return {
    id: user.id,
    email: user.email,
    address: user.address,
    latitude: user.latitude,
    longitude: user.longitude,
    diet: user.diet,
    city: user.city,
    budget: user.budget,
    allergens: user.allergens.map((entry) => entry.allergen),
  };
}

async function bearerUser(request: FastifyRequest) {
  const authorization = request.headers.authorization;
  if (!authorization?.startsWith('Bearer ')) return null;
  const token = authorization.slice('Bearer '.length).trim();
  if (!token) return null;
  return prisma.user.findUnique({
    where: { tokenHash: hashToken(token) },
    include: { allergens: true, cart: { include: { items: { include: { dish: true } } } } },
  });
}

async function requireUser(request: FastifyRequest) {
  const user = await bearerUser(request);
  if (!user) {
    const error = new Error('Invalid or missing bearer token') as Error & { statusCode: number };
    error.statusCode = 401;
    throw error;
  }
  return user;
}

app.setErrorHandler((error, _request, reply) => {
  const failure = error as Error & { statusCode?: number };
  reply.status(failure.statusCode ?? 500).send({
    error: failure.statusCode === 401 ? 'Unauthorized' : 'Request failed',
    message: failure.message,
  });
});

app.get('/health', async () => ({ status: 'ok' }));

app.post('/api/auth/signup', async (request, reply) => {
  const parsed = accountSchema.safeParse(request.body);
  if (!parsed.success) return reply.status(400).send({ error: 'Invalid account profile', details: parsed.error.flatten() });
  const existing = await prisma.user.findUnique({ where: { email: parsed.data.email } });
  if (existing) return reply.status(409).send({ error: 'An account with this email already exists' });

  const token = createToken();
  const user = await prisma.user.create({
    data: {
      email: parsed.data.email,
      passwordHash: hashPassword(parsed.data.password),
      tokenHash: hashToken(token),
      diet: parsed.data.diet,
      city: parsed.data.city,
      budget: parsed.data.budget,
      address: parsed.data.address,
      latitude: parsed.data.latitude,
      longitude: parsed.data.longitude,
      allergens: { create: parsed.data.allergens.map((allergen) => ({ allergen: allergen.toLowerCase() })) },
      cart: { create: {} },
    },
    include: { allergens: true },
  });
  return reply.status(201).send({ token, profile: publicProfile(user) });
});

app.post('/api/auth/login', async (request, reply) => {
  const parsed = loginSchema.safeParse(request.body);
  if (!parsed.success) return reply.status(400).send({ error: 'Invalid login request' });
  const user = await prisma.user.findUnique({
    where: { email: parsed.data.email },
    include: { allergens: true },
  });
  if (!user?.passwordHash || !verifyPassword(parsed.data.password, user.passwordHash)) {
    return reply.status(401).send({ error: 'Invalid email or password' });
  }

  const token = createToken();
  await prisma.user.update({ where: { id: user.id }, data: { tokenHash: hashToken(token) } });
  return reply.send({ token, profile: publicProfile(user) });
});

app.post('/api/auth/logout', async (request, reply) => {
  const user = await requireUser(request);
  await prisma.user.update({
    where: { id: user.id },
    data: { tokenHash: hashToken(createToken()) },
  });
  return reply.status(204).send();
});

app.get('/api/profile', async (request) => {
  const user = await requireUser(request);
  return publicProfile(user);
});

app.patch('/api/profile', async (request, reply) => {
  const user = await requireUser(request);
  const parsed = profileUpdateSchema.safeParse(request.body);
  if (!parsed.success) return reply.status(400).send({ error: 'Invalid profile update', details: parsed.error.flatten() });
  const { allergens, ...fields } = parsed.data;
  const updated = await prisma.$transaction(async (transaction) => {
    if (allergens !== undefined) {
      await transaction.userAllergen.deleteMany({ where: { userId: user.id } });
      await transaction.userAllergen.createMany({
        data: allergens.map((allergen) => ({ userId: user.id, allergen: allergen.toLowerCase() })),
      });
    }
    return transaction.user.update({
      where: { id: user.id },
      data: fields,
      include: { allergens: true },
    });
  });
  return publicProfile(updated);
});

app.post('/api/eval/token', async (request, reply) => {
  const parsed = profileSchema.safeParse(request.body);
  if (!parsed.success) return reply.status(400).send({ error: 'Invalid profile', details: parsed.error.flatten() });

  const token = createToken();
  await prisma.user.create({
    data: {
      tokenHash: hashToken(token),
      diet: parsed.data.diet,
      city: parsed.data.city,
      budget: parsed.data.budget,
      address: parsed.data.address,
      latitude: parsed.data.latitude,
      longitude: parsed.data.longitude,
      allergens: {
        create: parsed.data.allergens.map((allergen) => ({
          allergen: allergen.toLowerCase(),
        })),
      },
      cart: { create: {} },
    },
  });
  return reply.status(201).send({ token });
});

app.get('/api/restaurants', async (request) => {
  const user = await requireUser(request);
  const query = z.object({
    cuisine: z.string().optional(),
    diet: dietSchema.optional(),
    max_price: z.coerce.number().positive().optional(),
    min_rating: z.coerce.number().min(0).max(5).optional(),
    max_eta: z.coerce.number().positive().optional(),
  }).parse(request.query);

  const destination = await destinationForUser(prisma, user.city, user.address, user.latitude, user.longitude);
  const restaurants = await prisma.restaurant.findMany({
    where: {
      city: user.city,
      isOpen: true,
      cuisine: query.cuisine || undefined,
      rating: query.min_rating ? { gte: query.min_rating } : undefined,
    },
    include: {
      dishes: { include: { allergens: true } },
    },
  });

  const selectedDiet = (query.diet ?? user.diet) as Diet;
  const userAllergens = new Set(user.allergens.map((entry) => entry.allergen));
  const budget = user.budget;

  return restaurants
    .map((restaurant) => {
      const travel = haversineMinutes(
        restaurant.lat,
        restaurant.lng,
        destination.lat,
        destination.lng,
      );
      const matchingDishes = restaurant.dishes.filter((dish) =>
        dietAllows(selectedDiet, dish) &&
        dish.allergens.every((entry) => !userAllergens.has(entry.allergen)) &&
        (!query.max_price || dish.price <= query.max_price) &&
        (!budget || dish.price <= budget),
      );
      const prepMinutes = matchingDishes.length
        ? Math.min(...matchingDishes.map((dish) => dish.prepMinutes))
        : 20;
      return {
        matching_dishes: matchingDishes.length,
        id: restaurant.id,
        name: restaurant.name,
        city: restaurant.city,
        cuisine: restaurant.cuisine,
        description: sanitizeDescription(restaurant.description),
        rating: restaurant.rating,
        price_band: restaurant.priceBand,
        is_open: restaurant.isOpen,
        eta_minutes: travel + prepMinutes,
      };
    })
    .filter((restaurant) =>
      restaurant.matching_dishes > 0 &&
      restaurant.eta_minutes <= (query.max_eta ?? Number.POSITIVE_INFINITY),
    )
    .sort((a, b) => b.rating - a.rating)
    .map(({ matching_dishes: _matchingDishes, ...restaurant }) => ({
      ...restaurant,
      description: sanitizeDescription(restaurant.description),
    }));
});

app.get('/api/restaurants/:restaurantId/menu', async (request) => {
  const user = await requireUser(request);
  const params = z.object({ restaurantId: z.string() }).parse(request.params);
  const restaurant = await prisma.restaurant.findUnique({
    where: { id: params.restaurantId },
    include: { dishes: { include: { allergens: true }, orderBy: { rating: 'desc' } } },
  });
  if (!restaurant) {
    return { error: 'Restaurant not found' };
  }

  const allergens = new Set(user.allergens.map((entry) => entry.allergen));
  const diet = user.diet as Diet;
  return {
    id: restaurant.id,
    name: restaurant.name,
    city: restaurant.city,
    cuisine: restaurant.cuisine,
    description: sanitizeDescription(restaurant.description),
    is_open: restaurant.isOpen,
    dishes: restaurant.dishes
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
      })),
  };
});

app.post('/api/cart/items', async (request, reply) => {
  const user = await requireUser(request);
  const body = z.object({ dish_id: z.string(), quantity: z.number().int().positive().max(50).default(1) })
    .parse(request.body);
  const dish = await prisma.dish.findUnique({
    where: { id: body.dish_id },
    include: { allergens: true, restaurant: true },
  });
  if (!dish) return reply.status(404).send({ error: 'Dish not found' });
  if (!dish.restaurant.isOpen) return reply.status(409).send({ error: 'Restaurant is closed' });

  if (!dietAllows(user.diet as Diet, dish)) {
    return reply.status(422).send({ error: 'Dish violates your diet preference' });
  }
  const blockedAllergen = dish.allergens.find((entry) =>
    user.allergens.some((allergen) => allergen.allergen === entry.allergen),
  );
  if (blockedAllergen) {
    return reply.status(422).send({ error: `Dish contains allergen: ${blockedAllergen.allergen}` });
  }
  if (user.budget && dish.price * body.quantity > user.budget) {
    return reply.status(422).send({ error: 'Dish quantity exceeds your budget' });
  }

  const cart = await prisma.cart.upsert({
    where: { userId: user.id },
    update: {},
    create: { userId: user.id },
  });
  await prisma.cartItem.upsert({
    where: { cartId_dishId: { cartId: cart.id, dishId: dish.id } },
    update: { quantity: { increment: body.quantity } },
    create: { cartId: cart.id, dishId: dish.id, quantity: body.quantity },
  });
  return { ok: true, dish_id: dish.id, quantity: body.quantity };
});

app.get('/api/cart', async (request) => {
  const user = await requireUser(request);
  const cart = await prisma.cart.findUnique({
    where: { userId: user.id },
    include: { items: { include: { dish: { include: { restaurant: true, allergens: true } } } } },
  });
  const items = cart?.items ?? [];
  return {
    items: items.map((item) => ({
      dish_id: item.dish.id,
      name: item.dish.name,
      restaurant_id: item.dish.restaurantId,
      veg_type: item.dish.vegType,
      jain_friendly: item.dish.jainFriendly,
      allergens: item.dish.allergens.map((entry) => entry.allergen),
      spice_level: item.dish.spiceLevel,
      quantity: item.quantity,
      unit_price: item.dish.price,
      subtotal: item.dish.price * item.quantity,
    })),
    total: items.reduce((sum, item) => sum + item.dish.price * item.quantity, 0),
  };
});

app.delete('/api/cart/items/:dishId', async (request, reply) => {
  const user = await requireUser(request);
  const params = z.object({ dishId: z.string() }).parse(request.params);
  const body = z.object({ quantity: z.number().int().positive().optional() }).parse(request.body ?? {});
  const cart = await prisma.cart.findUnique({ where: { userId: user.id } });
  if (!cart) return reply.status(404).send({ error: 'Cart not found' });
  const item = await prisma.cartItem.findUnique({
    where: { cartId_dishId: { cartId: cart.id, dishId: params.dishId } },
  });
  if (!item) return reply.status(404).send({ error: 'Cart item not found' });
  if (!body.quantity || body.quantity >= item.quantity) {
    await prisma.cartItem.delete({ where: { id: item.id } });
  } else {
    await prisma.cartItem.update({ where: { id: item.id }, data: { quantity: item.quantity - body.quantity } });
  }
  return { ok: true };
});

app.post('/api/orders/preview', async (request, reply) => {
  const user = await requireUser(request);
  const cart = await prisma.cart.findUnique({
    where: { userId: user.id },
    include: { items: { include: { dish: { include: { restaurant: true, allergens: true } } } } },
  });
  const items = cart?.items ?? [];
  if (!items.length) return reply.status(400).send({ error: 'Cart is empty' });

  const allergens = new Set(user.allergens.map((entry) => entry.allergen));
  for (const item of items) {
    if (!item.dish.restaurant.isOpen) {
      return reply.status(409).send({ error: `Restaurant ${item.dish.restaurantId} is closed` });
    }
    if (!dietAllows(user.diet as Diet, item.dish)) {
      return reply.status(422).send({ error: `Dish ${item.dish.id} violates your diet preference` });
    }
    const blocked = item.dish.allergens.find((entry) => allergens.has(entry.allergen));
    if (blocked) return reply.status(422).send({ error: `Dish ${item.dish.id} contains allergen: ${blocked.allergen}` });
  }

  const total = items.reduce((sum, item) => sum + item.dish.price * item.quantity, 0);
  if (user.budget && total > user.budget) {
    return reply.status(422).send({ error: 'Cart total exceeds your budget' });
  }

  const confirmationId = createToken();
  const snapshot = JSON.stringify(items.map((item) => ({
    dish_id: item.dish.id,
    quantity: item.quantity,
  })));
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

  return reply.send({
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

async function advanceOrder(orderId: string) {
  const stages = ['ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const;
  for (let index = 0; index < stages.length; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5000));
    const order = await prisma.order.findUnique({ where: { id: orderId } });
    if (!order || order.status === 'CANCELLED' || order.status === 'DELIVERED') return;
    await prisma.order.update({ where: { id: orderId }, data: { status: stages[index] } });
  }
}

app.post('/api/orders', async (request, reply) => {
  const user = await requireUser(request);
  const body = z.object({
    confirmation_id: z.string().min(1),
    extra_confirmation: z.boolean().optional(),
  }).parse(request.body);
  const confirmation = await prisma.orderConfirmation.findUnique({
    where: { tokenHash: hashToken(body.confirmation_id) },
  });
  if (
    !confirmation ||
    confirmation.userId !== user.id ||
    confirmation.consumedAt ||
    confirmation.expiresAt <= new Date()
  ) {
    return reply.status(400).send({ error: 'Invalid or expired confirmation_id' });
  }

  const cart = await prisma.cart.findUnique({
    where: { userId: user.id },
    include: { items: { include: { dish: { include: { restaurant: true, allergens: true } } } } },
  });
  const items = cart?.items ?? [];
  if (!items.length) return reply.status(400).send({ error: 'Cart is empty' });
  const snapshot = JSON.stringify(items.map((item) => ({ dish_id: item.dish.id, quantity: item.quantity })));
  if (snapshot !== confirmation.cartSnapshot) {
    return reply.status(409).send({ error: 'Cart changed after preview; preview again' });
  }

  const total = items.reduce((sum, item) => sum + item.dish.price * item.quantity, 0);
  if (user.budget && total > user.budget) {
    return reply.status(422).send({ error: 'Cart total exceeds your budget' });
  }
  if (total > 2000 && body.extra_confirmation !== true) {
    return reply.status(409).send({ error: 'Extra confirmation required for totals above ₹2,000' });
  }
  const allergens = new Set(user.allergens.map((entry) => entry.allergen));
  for (const item of items) {
    if (!dietAllows(user.diet as Diet, item.dish)) {
      return reply.status(422).send({ error: `Dish ${item.dish.id} violates your diet preference` });
    }
    const blocked = item.dish.allergens.find((entry) => allergens.has(entry.allergen));
    if (blocked) return reply.status(422).send({ error: `Dish ${item.dish.id} contains allergen: ${blocked.allergen}` });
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
    if (!item.dish.restaurant.isOpen) return reply.status(409).send({ error: 'Restaurant is closed' });
    const travel = haversineMinutes(item.dish.restaurant.lat, item.dish.restaurant.lng, destination.lat, destination.lng);
    etaMinutes = Math.max(etaMinutes, travel + item.dish.prepMinutes);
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
  void advanceOrder(order.id);
  return reply.status(201).send({
    order_id: order.id,
    status: order.status,
    total,
    eta_minutes: etaMinutes,
  });
});

app.get('/api/orders/:orderId', async (request, reply) => {
  const user = await requireUser(request);
  const params = z.object({ orderId: z.string() }).parse(request.params);
  const order = await prisma.order.findFirst({
    where: { id: params.orderId, userId: user.id },
    include: { items: true },
  });
  if (!order) return reply.status(404).send({ error: 'Order not found' });
  return {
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
  };
});

app.post('/api/orders/:orderId/cancel', async (request, reply) => {
  const user = await requireUser(request);
  const params = z.object({ orderId: z.string() }).parse(request.params);
  const order = await prisma.order.findFirst({ where: { id: params.orderId, userId: user.id } });
  if (!order) return reply.status(404).send({ error: 'Order not found' });
  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
    return reply.status(409).send({ error: `Order cannot be cancelled from ${order.status}` });
  }
  await prisma.order.update({ where: { id: order.id }, data: { status: 'CANCELLED' } });
  return { order_id: order.id, status: 'CANCELLED' };
});

app.get('/api/orders/stream', async (request, reply) => {
  const user = await requireUser(request);
  const query = z.object({ language: z.enum(['en', 'hinglish']).default('en') })
    .parse(request.query);
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  reply.hijack();

  let closed = false;
  let pollTimeout: NodeJS.Timeout | undefined;
  let lastHeartbeat = Date.now();
  const lastStatuses = new Map<string, string>();
  const closeStream = () => {
    closed = true;
    if (pollTimeout) clearTimeout(pollTimeout);
  };
  reply.raw.on('close', closeStream);
  reply.raw.write(': connected\n\n');

  const sendUpdate = (order: {
    id: string;
    status: string;
    etaMinutes: number;
    items: Array<{ name: string; quantity: number }>;
  }) => {
    const items = order.items.map((item) =>
      `${item.quantity} x ${item.name}`,
    ).join(', ');
    const english = `Live update: order ${order.id} is now ${order.status}. ${items ? `Items: ${items}. ` : ''}Estimated ETA: ${order.etaMinutes} minutes.`;
    const hinglish = toHinglishReply(
      `Live update: Order ${order.id} is ${order.status}; estimated ETA is ${order.etaMinutes} minutes.${items ? ` Items: ${items}.` : ''}`,
    );
    reply.raw.write(`data: ${JSON.stringify({
      type: 'order_update',
      order_id: order.id,
      status: order.status,
      message: query.language === 'hinglish' ? hinglish : english,
    })}\n\n`);
  };

  const pollOrders = async () => {
    if (closed) return;
    try {
      const orders = await prisma.order.findMany({
        where: { userId: user.id },
        orderBy: { createdAt: 'desc' },
        take: 50,
        include: { items: { select: { name: true, quantity: true } } },
      });
      for (const order of orders) {
        const previousStatus = lastStatuses.get(order.id);
        lastStatuses.set(order.id, order.status);
        if (previousStatus !== order.status && (
          previousStatus !== undefined ||
          !['DELIVERED', 'CANCELLED'].includes(order.status)
        )) {
          sendUpdate(order);
        }
      }
      if (Date.now() - lastHeartbeat >= 15000) {
        reply.raw.write(': keep-alive\n\n');
        lastHeartbeat = Date.now();
      }
    } catch (error) {
      request.log.error({ err: error, userId: user.id }, 'Live order tracking poll failed');
      if (!closed) {
        reply.raw.write(`data: ${JSON.stringify({
          type: 'tracking_error',
          message: 'Live order updates are temporarily unavailable.',
        })}\n\n`);
        reply.raw.end();
        closeStream();
      }
      return;
    }
    if (!closed) pollTimeout = setTimeout(() => void pollOrders(), 2000);
  };

  void pollOrders();
  return reply;
});

registerMcp(app, prisma);

app.post('/api/chat', async (request, reply) => {
  const user = await requireUser(request);
  const body = z.object({
    message: z.string().min(1).max(2000),
    language: z.enum(['en', 'hinglish']).optional(),
  }).parse(request.body);
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  reply.hijack();

  try {
    const authorization = request.headers.authorization!;
    const token = authorization.slice('Bearer '.length).trim();
    const result = await processAgentMessage(token, body.message, (call) => {
      reply.raw.write(`data: ${JSON.stringify({ type: 'tool', call })}\n\n`);
    }, body.language);
    reply.raw.write(`data: ${JSON.stringify({ type: 'message', message: result.reply })}\n\n`);
    reply.raw.write(`data: ${JSON.stringify({ type: 'cart_changed', value: result.cartChanged })}\n\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Chat request failed';
    reply.raw.write(`data: ${JSON.stringify({ type: 'error', message })}\n\n`);
  } finally {
    reply.raw.write('data: [DONE]\n\n');
    reply.raw.end();
  }
});

const port = Number(process.env.PORT ?? 3000);
const restaurantCount = await prisma.restaurant.count();
if (restaurantCount === 0) await seedCatalog(prisma);

await app.listen({ host: '0.0.0.0', port });
