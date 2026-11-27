import { describe, expect, it } from 'vitest';
import { emailSchema, organizationNameSchema, passwordSchema, pdfUploadMetadataSchema } from '../packages/validation/src/index';

describe('foundation validation', () => {
  it('accepts reasonable organization names and rejects short names', () => {
    expect(organizationNameSchema.safeParse('Northstar Studio').success).toBe(true);
    expect(organizationNameSchema.safeParse('x').success).toBe(false);
  });

  it('validates email and password boundaries', () => {
    expect(emailSchema.safeParse('member@example.com').success).toBe(true);
    expect(emailSchema.safeParse('not-an-email').success).toBe(false);
    expect(passwordSchema.safeParse('a-secure-password').success).toBe(true);
    expect(passwordSchema.safeParse('short').success).toBe(false);
  });

  it('checks PDF name, media type, size, and file header together', () => {
    const valid = { fileName: 'agreement.pdf', contentType: 'application/pdf', size: 4096, header: '%PDF-' };
    expect(pdfUploadMetadataSchema.safeParse(valid).success).toBe(true);
    expect(pdfUploadMetadataSchema.safeParse({ ...valid, contentType: 'text/plain' }).success).toBe(false);
    expect(pdfUploadMetadataSchema.safeParse({ ...valid, size: 11 * 1024 * 1024 }).success).toBe(false);
    expect(pdfUploadMetadataSchema.safeParse({ ...valid, header: 'hello' }).success).toBe(false);
  });
});
