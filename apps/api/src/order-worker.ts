import type { PrismaClient } from '@prisma/client';

const nextStatus: Record<string, string | undefined> = {
  PLACED: 'ACCEPTED',
  ACCEPTED: 'PREPARING',
  PREPARING: 'OUT_FOR_DELIVERY',
  OUT_FOR_DELIVERY: 'DELIVERED',
};

export async function advanceDueOrders(
  prisma: PrismaClient,
  now = new Date(),
): Promise<number> {
  const dueOrders = await prisma.order.findMany({
    where: {
      status: { in: Object.keys(nextStatus) },
      nextStatusAt: { lte: now },
    },
    select: { id: true, status: true },
  });

  let advanced = 0;
  for (const order of dueOrders) {
    const status = nextStatus[order.status];
    if (!status) continue;

    const result = await prisma.order.updateMany({
      where: {
        id: order.id,
        status: order.status,
        nextStatusAt: { lte: now },
      },
      data: {
        status,
        nextStatusAt: status === 'DELIVERED'
          ? null
          : new Date(now.getTime() + 5000),
      },
    });
    advanced += result.count;
  }

  return advanced;
}
