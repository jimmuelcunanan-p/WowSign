import { describe, expect, it } from 'vitest';
import { constantTimeStringEqual } from '../supabase/functions/_shared/constant-time';

describe('constantTimeStringEqual', () => {
  it('accepts equal strings', async () => {
    await expect(constantTimeStringEqual('Bearer secret', 'Bearer secret')).resolves.toBe(true);
  });

  it('rejects strings that differ by content or length', async () => {
    await expect(constantTimeStringEqual('Bearer secret', 'Bearer secreu')).resolves.toBe(false);
    await expect(constantTimeStringEqual('Bearer secret', 'Bearer secret-extra')).resolves.toBe(false);
  });
});
