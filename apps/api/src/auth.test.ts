import { describe, expect, it } from 'vitest';
import { createToken, hashPassword, hashToken, verifyPassword } from './auth.js';

describe('account credentials', () => {
  it('creates distinct tokens and verifies only the correct password', () => {
    const passwordHash = hashPassword('correct horse battery staple');
    expect(verifyPassword('correct horse battery staple', passwordHash)).toBe(true);
    expect(verifyPassword('incorrect password', passwordHash)).toBe(false);
    expect(hashToken(createToken())).not.toBe(hashToken(createToken()));
  });
});
