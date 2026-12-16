import { z } from 'zod';

export const PROVIDER_ACTIONS = Object.freeze([
  'pay_pix',
  'pay_pix_silent',
  'approve_card',
  'decline_card',
  'delay',
  'timeout',
  'error500'
]);

export const providerActionSchema = z.enum(PROVIDER_ACTIONS);

export const simulateSchema = z.object({
  chargeId: z.string().min(1),
  action: providerActionSchema.optional()
}).passthrough();

export const providerEventSchema = z.object({
  id: z.string().min(1).optional(),
  provider_event_id: z.string().min(1).optional(),
  type: z.string().optional(),
  event_type: z.string().optional(),
  chargeId: z.string().optional(),
  charge_id: z.string().optional(),
  provider_ref: z.string().optional(),
  amount_cents: z.number().int().optional(),
  status: z.string().optional()
}).passthrough().refine((value) => Boolean(value.id || value.provider_event_id), {
  message: 'id único obrigatório.'
});

export const providerModeSchema = z.object({
  mode: providerActionSchema.optional(),
  active_mode: providerActionSchema.optional()
}).refine((value) => Boolean(value.mode || value.active_mode), {
  message: 'mode ou active_mode obrigatório.'
});
