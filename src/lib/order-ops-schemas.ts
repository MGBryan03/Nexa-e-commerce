import { z } from "zod";
import { ORDER_STATUSES } from "@/lib/admin";

/**
 * Fase 25 — operação de pedidos (schemas de entrada, zod .strict()).
 *
 * O vocabulário operacional canônico vive em `@/lib/order-ops-core`
 * (OpsStatus / OPS_LABEL / legacyToOps, outro agente). Para não acoplar
 * estes schemas a nomes ainda não congelados, o status operacional é
 * aceito como string curta e validado no servidor contra as chaves de
 * OPS_LABEL (ver order-ops.functions.ts). OPS_STATUSES_LOCAL abaixo é só
 * a lista presumida para UI/testes — se o core divergir, OPS_LABEL manda.
 */

export const OPS_STATUSES_LOCAL = [
  "received",
  "awaiting_payment",
  "confirmed",
  "picking",
  "awaiting_substitution",
  "checked",
  "packed",
  "ready",
  "out_for_delivery",
  "delivered",
  "cancelled",
] as const;
export type OpsStatusLocal = (typeof OPS_STATUSES_LOCAL)[number];

export const LEGACY_ORDER_STATUSES = ORDER_STATUSES;
export type LegacyOrderStatus = (typeof ORDER_STATUSES)[number];

export const OPS_PRIORITIES = ["low", "normal", "high"] as const;
export type OpsPriority = (typeof OPS_PRIORITIES)[number];
export const OPS_PRIORITY_LABEL: Record<OpsPriority, string> = {
  low: "Baixa",
  normal: "Normal",
  high: "Alta",
};

export const FULFILLMENT_TYPES = ["delivery", "pickup"] as const;
export type FulfillmentType = (typeof FULFILLMENT_TYPES)[number];
export const FULFILLMENT_LABEL: Record<FulfillmentType, string> = {
  delivery: "Entrega",
  pickup: "Retirada",
};

/** Espelha orders.payment_method (0015) — presencial + online bloqueado. */
export const OPS_PAYMENT_METHODS = [
  "cash",
  "card_on_delivery",
  "pix",
  "pix_online",
  "card_online",
] as const;
export type OpsPaymentMethod = (typeof OPS_PAYMENT_METHODS)[number];
export const OPS_PAYMENT_METHOD_LABEL: Record<OpsPaymentMethod, string> = {
  cash: "Dinheiro",
  card_on_delivery: "Cartão na entrega/retirada",
  pix: "Pix na entrega/retirada",
  pix_online: "Pix online",
  card_online: "Cartão online",
};

/** Espelha payment_transactions.status (0015). */
export const OPS_PAYMENT_STATUSES = [
  "pending",
  "processing",
  "authorized",
  "paid",
  "failed",
  "expired",
  "cancelled",
  "partially_refunded",
  "refunded",
  "disputed",
] as const;
export type OpsPaymentStatus = (typeof OPS_PAYMENT_STATUSES)[number];
export const OPS_PAYMENT_STATUS_LABEL: Record<OpsPaymentStatus, string> = {
  pending: "Pendente",
  processing: "Processando",
  authorized: "Autorizado",
  paid: "Pago",
  failed: "Falhou",
  expired: "Expirado",
  cancelled: "Cancelado",
  partially_refunded: "Reembolsado parcial",
  refunded: "Reembolsado",
  disputed: "Em disputa",
};

export const PICKING_STATUSES = [
  "pending",
  "picked",
  "partial",
  "unavailable",
  "substituted",
] as const;
export type PickingStatus = (typeof PICKING_STATUSES)[number];
export const PICKING_STATUS_LABEL: Record<PickingStatus, string> = {
  pending: "A separar",
  picked: "Separado",
  partial: "Parcial",
  unavailable: "Indisponível",
  substituted: "Substituído",
};

export const SUBSTITUTION_STATUSES = ["pending", "approved", "rejected"] as const;
export type SubstitutionStatus = (typeof SUBSTITUTION_STATUSES)[number];
export const SUBSTITUTION_DECISIONS = ["approved", "rejected"] as const;
export type SubstitutionDecision = (typeof SUBSTITUTION_DECISIONS)[number];

const uuid = z.string().uuid("Identificador inválido.");
const opsStatus = z
  .string()
  .trim()
  .min(1, "Status operacional obrigatório.")
  .max(64, "Status operacional inválido.")
  .regex(/^[a-z][a-z0-9_]*$/, "Status operacional inválido.");
const isoDateOrDateTime = z
  .string()
  .trim()
  .regex(
    /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2})?)?$/,
    "Data inválida (use AAAA-MM-DD ou ISO).",
  );
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => (v ? v : undefined));

export const listOpsOrdersSchema = z
  .object({
    /** Status operacional (chave de OPS_LABEL do core). */
    status: opsStatus.optional(),
    /** Alternativa legada: filtra por orders.status direto. */
    legacy_status: z.enum(ORDER_STATUSES).optional(),
    from: isoDateOrDateTime.optional(),
    to: isoDateOrDateTime.optional(),
    /** Busca por cliente (nome/telefone) ou número do pedido. */
    search: optionalText(120),
    payment_method: z.enum(OPS_PAYMENT_METHODS).optional(),
    /** Status financeiro (payment_transactions, 0015). */
    payment_status: z.enum(OPS_PAYMENT_STATUSES).optional(),
    fulfillment_type: z.enum(FULFILLMENT_TYPES).optional(),
    assignee_id: uuid.optional(),
    priority: z.enum(OPS_PRIORITIES).optional(),
    store_id: uuid.optional(),
    limit: z.number().int().min(1).max(300).optional().default(100),
    offset: z.number().int().min(0).max(100_000).optional().default(0),
  })
  .strict()
  .refine((v) => !(v.from && v.to) || v.from <= v.to, {
    message: "Período inválido: início depois do fim.",
  })
  .default({});
export type ListOpsOrdersInput = z.input<typeof listOpsOrdersSchema>;
export type ListOpsOrdersData = z.output<typeof listOpsOrdersSchema>;

export const getOpsOrderSchema = z.object({ id: uuid }).strict();
export type GetOpsOrderInput = z.input<typeof getOpsOrderSchema>;

export const transitionOpsOrderSchema = z
  .object({
    id: uuid,
    to: opsStatus,
    /** Versão operacional esperada (concorrência otimista); omitir = sem trava. */
    expected_version: z.number().int().min(0).optional(),
    reason: optionalText(500),
  })
  .strict();
export type TransitionOpsOrderInput = z.input<typeof transitionOpsOrderSchema>;

export const updatePickingSchema = z
  .object({
    order_id: uuid,
    order_item_id: uuid,
    status: z.enum(PICKING_STATUSES),
    picked_quantity: z.number().min(0).max(100_000).optional(),
    /** Peso separado em gramas (itens sale_mode='weight'). */
    picked_grams: z.number().int().min(0).max(10_000_000).optional(),
    notes: optionalText(500),
    /** Versão da linha de separação (concorrência); omitir = servidor lê a atual. */
    expected_version: z.number().int().min(1).optional(),
    /** EAN bipado: a RPC confere com o snapshot do item. */
    ean: optionalText(14),
  })
  .strict()
  .refine(
    (v) => v.status !== "picked" || v.picked_quantity !== undefined || v.picked_grams !== undefined,
    {
      message: "Informe a quantidade (ou o peso) separado ao confirmar o item.",
    },
  );
export type UpdatePickingInput = z.input<typeof updatePickingSchema>;

export const requestSubstitutionSchema = z
  .object({
    order_id: uuid,
    order_item_id: uuid,
    substitute_product_id: uuid,
    reason: optionalText(500),
  })
  .strict();
export type RequestSubstitutionInput = z.input<typeof requestSubstitutionSchema>;

export const decideSubstitutionSchema = z
  .object({
    substitution_id: uuid,
    decision: z.enum(SUBSTITUTION_DECISIONS),
    reason: optionalText(500),
    /** Quem decidiu de verdade (contact_me exige 'customer' p/ aprovar). */
    decision_source: z.enum(["customer", "admin"]).optional(),
    approved_action: z.enum(["substitute", "removal"]).optional(),
    financial_approved: z.boolean().optional(),
  })
  .strict();
export type DecideSubstitutionInput = z.input<typeof decideSubstitutionSchema>;

export const assignOrderSchema = z
  .object({
    id: uuid,
    /** null = remover responsável. Omitir = não mexer. */
    assignee_id: uuid.nullable().optional(),
    priority: z.enum(OPS_PRIORITIES).optional(),
    expected_version: z.number().int().min(1).optional(),
  })
  .strict()
  .refine((v) => v.assignee_id !== undefined || v.priority !== undefined, {
    message: "Informe responsável e/ou prioridade.",
  });
export type AssignOrderInput = z.input<typeof assignOrderSchema>;

export const saveInternalNoteSchema = z
  .object({
    id: uuid,
    /** Texto vazio apaga a nota (mesma regra de updateAdminOrder). */
    notes: z.string().max(5_000),
  })
  .strict();
export type SaveInternalNoteInput = z.input<typeof saveInternalNoteSchema>;

export const listAssigneesSchema = z.object({ store_id: uuid.optional() }).strict().default({});
export type ListAssigneesInput = z.input<typeof listAssigneesSchema>;
