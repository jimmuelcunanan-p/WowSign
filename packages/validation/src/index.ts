import { z } from 'zod';

export const organizationNameSchema = z.string().trim().min(2).max(120);
export const emailSchema = z.string().trim().email().max(254);
export const passwordSchema = z.string().min(8).max(128);
export const pdfUploadMetadataSchema = z.object({
  fileName: z.string().min(5).max(255).regex(/\.pdf$/i),
  contentType: z.literal('application/pdf'),
  size: z.number().int().min(1).max(10 * 1024 * 1024),
  header: z.literal('%PDF-'),
});
export const signerDraftSchema = z.object({
  email: emailSchema.transform(value => value.toLowerCase()),
  displayName: z.string().trim().min(1).max(120),
  signingOrder: z.number().int().min(1).max(50),
});
export const fieldPlacementSchema = z.object({
  signerId: z.uuid(),
  fieldType: z.enum(['signature', 'initials', 'date', 'text', 'checkbox']),
  pageNumber: z.number().int().min(1).max(100),
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  width: z.number().gt(0).max(1),
  height: z.number().gt(0).max(1),
  label: z.string().max(100).default(''),
  required: z.boolean().default(true),
}).refine(value => value.x + value.width <= 1 && value.y + value.height <= 1, { message: 'Field must stay inside the PDF page.' });
export const fieldValueSchema = z.object({ field_id: z.uuid(), value: z.string().max(4000) });
export const signatureSubmissionSchema = z.object({
  method: z.enum(['drawn', 'typed']),
  typedName: z.string().trim().min(1).max(120).optional(),
  signaturePng: z.string().min(32).max(600_000).optional(),
  fieldValues: z.array(fieldValueSchema).max(100),
}).refine(value => (value.method === 'typed') === Boolean(value.typedName), { message: 'Typed signatures require a name; drawn signatures do not.' })
  .refine(value => value.method !== 'drawn' || Boolean(value.signaturePng), { message: 'Drawn signatures require an image.' });
