import { z } from "zod";
import { OPS_STATUSES, type OpsStatus } from "@/lib/order-ops-core";

/**
 * Fase 26 — Meus Pedidos (schemas de entrada, zod .strict()).
 *
 * Espelha a migration 0017 (drizzle/migrations/
 * 0017_fase26_meus_pedidos.sql, ainda NÃO aplicada): RPCs do cliente
 * autenticado (my_orders_*, dono = auth.uid() no banco), do visitante
 * pelo token (guest_my_order_*, só service_role no servidor, hash do
 * token) e o lado da loja das filas novas (admin_*_info /
 * admin_decide_cancellation_request).
 *
 * Regras que estes schemas + o banco impõem juntos:
 * - campo desconhecido é recusado (.strict): cliente nunca manda
 *   user_id, status, total nem decisão da loja;
 * - toda ação leva idempotency_key (uuid gerado pela UI por tentativa
 *   lógica; retry da mesma ação reusa a chave);
 * - token do visitante é opaco (20–200 chars); link inválido,
 *   expirado ou revogado é o mesmo "não encontrado" no servidor.
 */

export const MY_ORDER_OPERATIONAL_STATUSES = OPS_STATUSES;
export type MyOrderOperationalStatus = OpsStatus;

/** Status legado (orders.status, 0002) — continua vindo no detalhe. */
export const MY_ORDER_LEGACY_STATUSES = [
  "pending_confirmation",
  "confirmed",
  "preparing",
  "ready_for_delivery",
  "out_for_delivery",
  "delivered",
  "cancelled",
] as const;
export type MyOrderLegacyStatus = (typeof MY_ORDER_LEGACY_STATUSES)[number];

export const SUBSTITUTION_DECISIONS = ["approved", "rejected"] as const;
export type MySubstitutionDecision = (typeof SUBSTITUTION_DECISIONS)[number];
export const SUBSTITUTION_APPROVED_ACTIONS = ["substitute", "removal"] as const;
export type MySubstitutionApprovedAction = (typeof SUBSTITUTION_APPROVED_ACTIONS)[number];
export const MY_SUBSTITUTION_STATUSES = [
  "pending",
  "approved",
  "rejected",
  "applied",
  "removed",
] as const;
export type MySubstitutionStatus = (typeof MY_SUBSTITUTION_STATUSES)[number];
export const MY_SUBSTITUTION_STATUS_LABEL: Record<MySubstitutionStatus, string> = {
  pending: "Aguardando sua decisão",
  approved: "Aprovada por você",
  rejected: "Recusada por você",
  applied: "Substituição aplicada",
  removed: "Item removido",
};

export const CANCELLATION_REQUEST_STATUSES = ["pending", "approved", "rejected"] as const;
export type CancellationRequestStatus = (typeof CANCELLATION_REQUEST_STATUSES)[number];
export const CANCELLATION_REQUEST_STATUS_LABEL: Record<CancellationRequestStatus, string> = {
  pending: "Aguardando a loja decidir",
  approved: "Cancelamento aprovado",
  rejected: "Cancelamento não aprovado",
};
/** automatic = cancela na hora; store_review = loja decide antes. */
export const CANCELLATION_MODES = ["automatic", "store_review"] as const;
export type CancellationMode = (typeof CANCELLATION_MODES)[number];

export const INFO_REQUEST_KINDS = [
  "confirm_address",
  "confirm_phone",
  "confirm_schedule",
  "confirm_weight",
  "other",
] as const;
export type InfoRequestKind = (typeof INFO_REQUEST_KINDS)[number];
export const INFO_REQUEST_KIND_LABEL: Record<InfoRequestKind, string> = {
  confirm_address: "Confirmar endereço",
  confirm_phone: "Confirmar telefone",
  confirm_schedule: "Confirmar horário",
  confirm_weight: "Confirmar peso",
  other: "Confirmação da loja",
};
export const INFO_REQUEST_STATUSES = ["pending", "responded", "cancelled", "expired"] as const;
export type InfoRequestStatus = (typeof INFO_REQUEST_STATUSES)[number];

/** Eventos do centro de notificações (notifications.event, 0017). */
export const MY_ORDER_NOTIFICATION_EVENTS = [
  "order_received",
  "order_awaiting_payment",
  "order_confirmed",
  "order_preparing",
  "order_ready",
  "order_out_for_delivery",
  "order_delivered",
  "order_cancelled",
  "order_substitution_requested",
  "order_substitution_decided",
  "order_info_requested",
  "order_cancellation_requested",
  "order_cancellation_decided",
] as const;
export type MyOrderNotificationEvent = (typeof MY_ORDER_NOTIFICATION_EVENTS)[number];

/** Tipos de evento da timeline sanitizada (projeção de order_events). */
export const MY_ORDER_TIMELINE_TYPES = [
  "order.created",
  "order.operational_transition",
  "order.legacy_status_sync",
  "order.cancelled",
  "order.substitution_requested",
  "order.substitution_decided",
  "order.cancellation_requested",
  "order.cancellation_decided",
  "order.info_requested",
  "order.info_responded",
  "order.review_submitted",
  "order.guest_link_rotated",
  "order.guest_link_revoked",
] as const;
export type MyOrderTimelineType = (typeof MY_ORDER_TIMELINE_TYPES)[number];

/**
 * Em quais estados o cliente pode solicitar cancelamento (espelha a
 * RPC): antes de conferir. O modo (automático × loja decide) depende
 * também de pagamento capturado e vem pronto em actions do detalhe.
 */
export function canRequestCancellation(operationalStatus: string | null | undefined): boolean {
  return (
    operationalStatus === "received" ||
    operationalStatus === "awaiting_payment" ||
    operationalStatus === "confirmed" ||
    operationalStatus === "picking" ||
    operationalStatus === "awaiting_substitution"
  );
}

/** Avaliação é pós-entrega e uma vez só (janela de 90 dias no banco). */
export function canReviewOrder(
  operationalStatus: string | null | undefined,
  hasReview: boolean,
): boolean {
  return operationalStatus === "delivered" && !hasReview;
}

const uuid = z.string().uuid("Identificador inválido.");
const idempotencyKey = z.string().uuid("Chave de idempotência inválida: gere um uuid por ação.");
const guestToken = z
  .string()
  .trim()
  .min(20, "Link de acompanhamento inválido.")
  .max(200, "Link de acompanhamento inválido.");
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => (v ? v : undefined));

// ---------------------------------------------------------------------------
// Cliente autenticado
// ---------------------------------------------------------------------------

export const listMyOrdersSchema = z
  .object({
    // OPS_STATUSES é constante não-vazia do core (readonly OpsStatus[]).
    operational_status: z
      .enum(OPS_STATUSES as unknown as readonly [OpsStatus, ...OpsStatus[]])
      .optional(),
    limit: z.number().int().min(1).max(100).optional().default(20),
    offset: z.number().int().min(0).max(100_000).optional().default(0),
  })
  .strict()
  .default({});
export type ListMyOrdersInput = z.input<typeof listMyOrdersSchema>;
export type ListMyOrdersData = z.output<typeof listMyOrdersSchema>;

export const getMyOrderSchema = z.object({ order_id: uuid }).strict();
export type GetMyOrderInput = z.input<typeof getMyOrderSchema>;

export const decideMySubstitutionSchema = z
  .object({
    order_id: uuid,
    substitution_id: uuid,
    decision: z.enum(SUBSTITUTION_DECISIONS),
    /** Só no approved: aprovar o substituto ou a remoção do item. */
    approved_action: z.enum(SUBSTITUTION_APPROVED_ACTIONS).optional(),
    reason: optionalText(500),
    idempotency_key: idempotencyKey,
  })
  .strict()
  .refine((v) => v.decision !== "rejected" || !v.approved_action, {
    message: "Recusar não leva ação aprovada; aprove a remoção se for o caso.",
  });
export type DecideMySubstitutionInput = z.input<typeof decideMySubstitutionSchema>;

export const requestMyCancellationSchema = z
  .object({
    order_id: uuid,
    reason: optionalText(500),
    idempotency_key: idempotencyKey,
  })
  .strict();
export type RequestMyCancellationInput = z.input<typeof requestMyCancellationSchema>;

export const reviewMyOrderSchema = z
  .object({
    order_id: uuid,
    rating: z.number().int().min(1).max(5),
    comment: optionalText(1000),
    idempotency_key: idempotencyKey,
  })
  .strict();
export type ReviewMyOrderInput = z.input<typeof reviewMyOrderSchema>;

export const respondMyInfoRequestSchema = z
  .object({
    order_id: uuid,
    request_id: uuid,
    /** true = está correto; false = corrigir (exige response). */
    confirmed: z.boolean(),
    response: optionalText(1000),
    idempotency_key: idempotencyKey,
  })
  .strict()
  .refine((v) => v.confirmed || !!v.response, {
    message: "Informe a correção quando não confirmar a informação.",
  });
export type RespondMyInfoRequestInput = z.input<typeof respondMyInfoRequestSchema>;

export const revokeMyGuestTokenSchema = z.object({ order_id: uuid }).strict();
export type RevokeMyGuestTokenInput = z.input<typeof revokeMyGuestTokenSchema>;

export const rotateMyGuestTokenSchema = z
  .object({
    order_id: uuid,
    valid_days: z.number().int().min(1).max(365).optional().default(90),
  })
  .strict();
export type RotateMyGuestTokenInput = z.input<typeof rotateMyGuestTokenSchema>;

// ---------------------------------------------------------------------------
// Visitante pelo token (o token identifica o pedido; sem order_id)
// ---------------------------------------------------------------------------

export const getGuestMyOrderSchema = z.object({ token: guestToken }).strict();
export type GetGuestMyOrderInput = z.input<typeof getGuestMyOrderSchema>;

export const decideGuestSubstitutionSchema = z
  .object({
    token: guestToken,
    substitution_id: uuid,
    decision: z.enum(SUBSTITUTION_DECISIONS),
    approved_action: z.enum(SUBSTITUTION_APPROVED_ACTIONS).optional(),
    reason: optionalText(500),
    idempotency_key: idempotencyKey,
  })
  .strict()
  .refine((v) => v.decision !== "rejected" || !v.approved_action, {
    message: "Recusar não leva ação aprovada; aprove a remoção se for o caso.",
  });
export type DecideGuestSubstitutionInput = z.input<typeof decideGuestSubstitutionSchema>;

export const requestGuestCancellationSchema = z
  .object({
    token: guestToken,
    reason: optionalText(500),
    idempotency_key: idempotencyKey,
  })
  .strict();
export type RequestGuestCancellationInput = z.input<typeof requestGuestCancellationSchema>;

export const reviewGuestOrderSchema = z
  .object({
    token: guestToken,
    rating: z.number().int().min(1).max(5),
    comment: optionalText(1000),
    idempotency_key: idempotencyKey,
  })
  .strict();
export type ReviewGuestOrderInput = z.input<typeof reviewGuestOrderSchema>;

export const respondGuestInfoRequestSchema = z
  .object({
    token: guestToken,
    request_id: uuid,
    confirmed: z.boolean(),
    response: optionalText(1000),
    idempotency_key: idempotencyKey,
  })
  .strict()
  .refine((v) => v.confirmed || !!v.response, {
    message: "Informe a correção quando não confirmar a informação.",
  });
export type RespondGuestInfoRequestInput = z.input<typeof respondGuestInfoRequestSchema>;

export const revokeGuestTokenByTokenSchema = z.object({ token: guestToken }).strict();
export type RevokeGuestTokenByTokenInput = z.input<typeof revokeGuestTokenByTokenSchema>;

// ---------------------------------------------------------------------------
// Lado da loja (admin): pedir info e decidir cancelamento pendente
// ---------------------------------------------------------------------------

export const adminRequestOrderInfoSchema = z
  .object({
    order_id: uuid,
    kind: z.enum(INFO_REQUEST_KINDS),
    /** Texto PARA o cliente (ele lê exatamente isto). */
    message: z.string().trim().min(1).max(500),
    idempotency_key: idempotencyKey,
    /** ISO; omitir = 7 dias (máx. 30, validado no banco). */
    expires_at: z.string().datetime({ offset: true }).optional(),
  })
  .strict();
export type AdminRequestOrderInfoInput = z.input<typeof adminRequestOrderInfoSchema>;

export const adminCancelOrderInfoRequestSchema = z.object({ request_id: uuid }).strict();
export type AdminCancelOrderInfoRequestInput = z.input<typeof adminCancelOrderInfoRequestSchema>;

export const adminDecideCancellationRequestSchema = z
  .object({
    request_id: uuid,
    decision: z.enum(["approved", "rejected"]),
    /** Obrigatório ao recusar (o cliente lê o motivo). */
    reason: optionalText(500),
  })
  .strict()
  .refine((v) => v.decision !== "rejected" || !!v.reason, {
    message: "Informe o motivo ao recusar o cancelamento.",
  });
export type AdminDecideCancellationRequestInput = z.input<
  typeof adminDecideCancellationRequestSchema
>;
