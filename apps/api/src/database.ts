import { createClient } from '@libsql/client';
import { PrismaLibSQL } from '@prisma/adapter-libsql';
import { PrismaClient } from '@prisma/client';
import { readFile } from 'node:fs/promises';

const requiredTables = [
  'User',
  'UserAllergen',
  'Restaurant',
  'Dish',
  'DishAllergen',
  'Cart',
  'CartItem',
  'Order',
  'OrderItem',
  'OrderConfirmation',
];

function tursoConnection() {
  const url = process.env.TURSO_DATABASE_URL;
  if (!url) return null;

  const authToken = process.env.TURSO_AUTH_TOKEN;
  if (!url.startsWith('file:') && !authToken) {
    throw new Error('TURSO_AUTH_TOKEN is required when TURSO_DATABASE_URL is remote.');
  }
  return { url, authToken };
}

export function createPrismaClient() {
  const connection = tursoConnection();
  if (!connection) return new PrismaClient();
  return new PrismaClient({ adapter: new PrismaLibSQL(connection) });
}

export async function ensureTursoSchema() {
  const connection = tursoConnection();
  if (!connection) return;

  const client = createClient(connection);
  try {
    const result = await client.execute(
      "SELECT name FROM sqlite_master WHERE type = 'table'",
    );
    const tableNames = new Set(result.rows.map((row) => String(row.name)));
    const existingRequiredTables = requiredTables.filter((name) => tableNames.has(name));
    if (
      existingRequiredTables.length > 0 &&
      existingRequiredTables.length < requiredTables.length
    ) {
      throw new Error('Turso database contains an incomplete Twiggy schema.');
    }

    if (existingRequiredTables.length === 0) {
      const initialMigration = await readFile(
        new URL('../prisma/migrations/00000000000000_init/migration.sql', import.meta.url),
        'utf8',
      );
      await client.executeMultiple(initialMigration);
    }

    const orderColumns = await client.execute('PRAGMA table_info("Order")');
    if (!orderColumns.rows.some((row) => String(row.name) === 'nextStatusAt')) {
      const orderStatusMigration = await readFile(
        new URL('../prisma/migrations/00000000000001_order_status_schedule/migration.sql', import.meta.url),
        'utf8',
      );
      await client.executeMultiple(orderStatusMigration);
    }

    if (!tableNames.has('AgentConversation')) {
      const agentConversationMigration = await readFile(
        new URL('../prisma/migrations/00000000000002_agent_conversation_state/migration.sql', import.meta.url),
        'utf8',
      );
      await client.executeMultiple(agentConversationMigration);
    }
  } finally {
    await client.close();
  }
}
