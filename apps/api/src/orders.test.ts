import { describe, expect, it } from 'vitest';
import { cartMatchesSnapshot } from './orders.js';

describe('checkout cart snapshot', () => {
  it('matches cart items independent of their database return order', () => {
    expect(cartMatchesSnapshot(
      '[{"dish_id":"D2","quantity":1},{"dish_id":"D1","quantity":2}]',
      [{ dish_id: 'D1', quantity: 2 }, { dish_id: 'D2', quantity: 1 }],
    )).toBe(true);
  });

  it('rejects changed or malformed cart snapshots', () => {
    expect(cartMatchesSnapshot(
      '[{"dish_id":"D1","quantity":1}]',
      [{ dish_id: 'D1', quantity: 2 }],
    )).toBe(false);
    expect(cartMatchesSnapshot('not-json', [{ dish_id: 'D1', quantity: 1 }])).toBe(false);
  });
});
