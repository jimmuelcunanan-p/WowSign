import { describe, expect, it } from 'vitest';
import { hmacHex, validateWebhookUrl } from '../apps/api/src/webhooks';

describe('webhook signing and destination checks', () => {
  it('computes the standard HMAC-SHA256 digest', async () => {
    await expect(hmacHex('key','The quick brown fox jumps over the lazy dog')).resolves.toBe('f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8');
  });

  it('allows HTTPS public hosts and rejects local or non-HTTPS destinations', () => {
    expect(validateWebhookUrl('https://example.com/sign')).toBe(true);
    expect(validateWebhookUrl('http://example.com/sign')).toBe(false);
    expect(validateWebhookUrl('https://localhost/hook')).toBe(false);
    expect(validateWebhookUrl('https://127.0.0.1/hook')).toBe(false);
    expect(validateWebhookUrl('https://192.168.1.2/hook')).toBe(false);
    expect(validateWebhookUrl('https://100.64.0.8/hook')).toBe(false);
    expect(validateWebhookUrl('https://169.254.169.254/latest/meta-data')).toBe(false);
    expect(validateWebhookUrl('https://192.0.2.10/hook')).toBe(false);
    expect(validateWebhookUrl('https://198.51.100.10/hook')).toBe(false);
    expect(validateWebhookUrl('https://203.0.113.10/hook')).toBe(false);
    expect(validateWebhookUrl('https://[::1]/hook')).toBe(false);
    expect(validateWebhookUrl('https://printer.local/hook')).toBe(false);
    expect(validateWebhookUrl('https://service.home.arpa/hook')).toBe(false);
    expect(validateWebhookUrl('https://bad..example.com/hook')).toBe(false);
  });
});
