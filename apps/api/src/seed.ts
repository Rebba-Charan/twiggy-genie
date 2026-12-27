import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '@prisma/client';
import { createPrismaClient, ensureTursoSchema } from './database.js';

type RestaurantRow = {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
};

type DishRow = {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: string;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
};

export async function seedCatalog(prisma: PrismaClient) {
  const candidates = [
    path.resolve(process.cwd(), 'twiggy_genie_v1'),
    path.resolve(process.cwd(), '../../twiggy_genie_v1'),
  ];
  const datasetDir =
    candidates.find((candidate) => existsSync(path.join(candidate, 'restaurants.json'))) ??
    candidates[0];
  const restaurants = JSON.parse(
    await readFile(path.join(datasetDir, 'restaurants.json'), 'utf8'),
  ) as RestaurantRow[];
  const dishes = JSON.parse(
    await readFile(path.join(datasetDir, 'dishes.json'), 'utf8'),
  ) as DishRow[];

  await prisma.$transaction([
    prisma.cartItem.deleteMany(),
    prisma.cart.deleteMany(),
    prisma.orderItem.deleteMany(),
    prisma.order.deleteMany(),
    prisma.orderConfirmation.deleteMany(),
    prisma.dishAllergen.deleteMany(),
    prisma.dish.deleteMany(),
    prisma.restaurant.deleteMany(),
  ]);

  await prisma.restaurant.createMany({
    data: restaurants.map((restaurant) => ({
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
      description: restaurant.description,
      lat: restaurant.lat,
      lng: restaurant.lng,
      rating: restaurant.rating,
      openHours: restaurant.open_hours,
      isOpen: restaurant.is_open,
      priceBand: restaurant.price_band,
    })),
  });

  await prisma.dish.createMany({
    data: dishes.map((dish) => ({
      id: dish.id,
      restaurantId: dish.restaurant_id,
      name: dish.name,
      vegType: dish.veg_type,
      jainFriendly: dish.jain_friendly,
      spiceLevel: dish.spice_level,
      price: dish.price,
      prepMinutes: dish.prep_minutes,
      rating: dish.rating,
    })),
  });

  await prisma.dishAllergen.createMany({
    data: dishes.flatMap((dish) =>
      dish.allergens.map((allergen) => ({ dishId: dish.id, allergen })),
    ),
  });

  console.log(`Seeded ${restaurants.length} restaurants and ${dishes.length} dishes`);
}

const isMain = process.argv[1]
  ? path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  : false;

if (isMain) {
  const prisma = createPrismaClient();
  ensureTursoSchema()
    .then(() => seedCatalog(prisma))
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    })
    .finally(async () => prisma.$disconnect());
}
