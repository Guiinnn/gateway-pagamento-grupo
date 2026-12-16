import { z } from 'zod';

export const createChargeSchema = z.object({
  amount_cents: z.number().int().positive(),
  currency: z.enum(['BRL']).default('BRL'),
  method: z.enum(['pix', 'card']),
  customer: z.object({
    name: z.string().trim().min(1).max(120),
    email: z.email('E-mail inválido.').trim(),
    document: z.string().trim().min(1).max(32)
  }).passthrough(),
  description: z.string().trim().max(200).optional()
}).passthrough();
