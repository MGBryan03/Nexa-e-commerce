import { z } from "zod";

/**
 * Fase 27 — logística (schemas de entrada, zod .strict()).
 * Validação de negócio (sobreposição de CEP, janela da faixa, estado do
 * pedido/entregador) fica no servidor/banco; aqui só forma e limites.
 */

const uuid = z.string().uuid("Identificador inválido.");
const money = z.number().finite().min(0, "Valor não pode ser negativo.").max(100_000);
const cep = z
  .string()
  .transform((v) => v.replace(/\D/g, ""))
  .refine((v) => /^\d{8}$/.test(v) && !/^(\d)\1{7}$/.test(v), "CEP deve ter 8 números.");

export const deliverySettingsSchema = z
  .object({
    minOrder: money,
    fee: money,
    freeThreshold: money.nullable(),
    minLeadMinutes: z
      .number()
      .int()
      .min(0)
      .max(60 * 24 * 7),
    maxDaysAhead: z.number().int().min(0).max(60),
    deliveryEnabled: z.boolean(),
    pickupEnabled: z.boolean(),
    pickupAddress: z.string().trim().max(300).nullable(),
    pickupInstructions: z.string().trim().max(500).nullable(),
  })
  .strict();
export type DeliverySettingsInput = z.infer<typeof deliverySettingsSchema>;

export const deliverySlotSchema = z
  .object({
    id: z
      .string()
      .trim()
      .min(1)
      .max(20)
      .regex(/^[a-z0-9][a-z0-9-]*$/i, "Código da faixa: letras, números e hífen (máx. 20)."),
    label: z.string().trim().min(1).max(80),
    startHour: z.number().int().min(0).max(23),
    endHour: z.number().int().min(1).max(24),
    capacity: z.number().int().min(0).max(10_000),
    weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7),
    active: z.boolean(),
  })
  .strict()
  .refine((s) => s.endHour > s.startHour, "Hora final deve ser depois da inicial.")
  .refine((s) => new Set(s.weekdays).size === s.weekdays.length, "Dias repetidos na faixa.");
export type DeliverySlotInput = z.infer<typeof deliverySlotSchema>;

export const deleteSlotSchema = z.object({ id: z.string().trim().min(1).max(20) }).strict();

export const deliveryZoneSchema = z
  .object({
    id: uuid.optional(),
    name: z.string().trim().min(1).max(120),
    cepStart: cep,
    cepEnd: cep,
    feeOverride: money.nullable(),
    active: z.boolean(),
  })
  .strict()
  .refine((z) => z.cepStart <= z.cepEnd, "CEP inicial maior que o CEP final.");
export type DeliveryZoneInput = z.infer<typeof deliveryZoneSchema>;

export const deleteZoneSchema = z.object({ id: uuid }).strict();

export const deliveryClosureSchema = z
  .object({
    day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Data inválida."),
    reason: z.string().trim().min(1).max(200),
  })
  .strict();
export type DeliveryClosureInput = z.infer<typeof deliveryClosureSchema>;

export const deleteClosureSchema = z
  .object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Data inválida.") })
  .strict();

export const courierSchema = z
  .object({
    id: uuid.optional(),
    name: z.string().trim().min(2).max(120),
    phone: z.string().trim().max(30).nullable(),
    userId: uuid.nullable(),
    vehicle: z.string().trim().max(80).nullable(),
    active: z.boolean(),
    available: z.boolean(),
    notes: z.string().trim().max(500).nullable(),
  })
  .strict();
export type CourierInput = z.infer<typeof courierSchema>;

export const assignDeliverySchema = z
  .object({
    orderId: uuid,
    courierId: uuid,
    routeSequence: z.number().int().min(1).max(999).nullable(),
    reason: z.string().trim().max(300).nullable(),
  })
  .strict();
export type AssignDeliveryInput = z.infer<typeof assignDeliverySchema>;

export const unassignDeliverySchema = z
  .object({ assignmentId: uuid, reason: z.string().trim().min(3).max(300) })
  .strict();

export const reorderRouteSchema = z
  .object({
    courierId: uuid,
    assignmentIds: z.array(uuid).min(1).max(200),
  })
  .strict()
  .refine(
    (v) => new Set(v.assignmentIds).size === v.assignmentIds.length,
    "Entrega repetida na rota.",
  );

export const generateProofCodeSchema = z.object({ orderId: uuid }).strict();

export const courierActionSchema = z
  .object({
    assignmentId: uuid,
    occurrence: z.string().trim().max(500).nullable(),
    idempotencyKey: z.string().trim().min(8).max(120),
  })
  .strict();
export type CourierActionInput = z.infer<typeof courierActionSchema>;

export const confirmDeliverySchema = z
  .object({
    assignmentId: uuid,
    proofCode: z
      .string()
      .trim()
      .regex(/^\d{4,8}$/, "Código de recebimento inválido."),
    receiverName: z.string().trim().max(120).nullable(),
    occurrence: z.string().trim().max(500).nullable(),
    idempotencyKey: z.string().trim().min(8).max(120),
  })
  .strict();
export type ConfirmDeliveryInput = z.infer<typeof confirmDeliverySchema>;

export const adminConfirmDeliverySchema = z
  .object({
    assignmentId: uuid,
    receiverName: z.string().trim().max(120).nullable(),
    reason: z.string().trim().min(5).max(500),
    idempotencyKey: z.string().trim().min(8).max(120),
  })
  .strict();

export const logisticsQueueSchema = z
  .object({
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable(),
  })
  .strict();
