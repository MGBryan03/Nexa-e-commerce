import { redactForLog } from "@/lib/security-core";
import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "@/integrations/supabase/types";
import { parseOrThrow } from "@/lib/admin-schemas";
import {
  checkCheckoutRateLimit,
  generateOpaqueToken,
  hashOpaqueToken,
  requestIpMaterial,
  RATE_LIMITED_MESSAGE,
} from "@/lib/checkout.functions";
import { legacyToOps, opsStatusLabel } from "@/lib/order-ops-core";
import {
  adminCancelOrderInfoRequestSchema,
  adminDecideCancellationRequestSchema,
  adminRequestOrderInfoSchema,
  canRequestCancellation,
  canReviewOrder,
  decideGuestSubstitutionSchema,
  decideMySubstitutionSchema,
  getGuestMyOrderSchema,
  getMyOrderSchema,
  listMyOrdersSchema,
  requestGuestCancellationSchema,
  requestMyCancellationSchema,
  respondGuestInfoRequestSchema,
  respondMyInfoRequestSchema,
  reviewGuestOrderSchema,
  reviewMyOrderSchema,
  revokeGuestTokenByTokenSchema,
  revokeMyGuestTokenSchema,
  rotateMyGuestTokenSchema,
  type AdminCancelOrderInfoRequestInput,
  type AdminDecideCancellationRequestInput,
  type AdminRequestOrderInfoInput,
  type CancellationMode,
  type CancellationRequestStatus,
  type DecideGuestSubstitutionInput,
  type DecideMySubstitutionInput,
  type GetGuestMyOrderInput,
  type GetMyOrderInput,
  type InfoRequestKind,
  type InfoRequestStatus,
  type ListMyOrdersInput,
  type MySubstitutionApprovedAction,
  type MySubstitutionStatus,
  type RequestGuestCancellationInput,
  type RequestMyCancellationInput,
  type RespondGuestInfoRequestInput,
  type RespondMyInfoRequestInput,
  type ReviewGuestOrderInput,
  type ReviewMyOrderInput,
  type RevokeGuestTokenByTokenInput,
  type RevokeMyGuestTokenInput,
  type RotateMyGuestTokenInput,
} from "@/lib/my-orders-schemas";

/**
 * Fase 26 — Meus Pedidos (server functions do cliente e do visitante).
 *
 * Contrato de banco: migration 0017 (drizzle/migrations/
 * 0017_fase26_meus_pedidos.sql, ainda NÃO aplicada; aplicar depois da
 * 0016). RPCs my_orders_* rodam como o cliente autenticado
 * (requireSupabaseAuth, dono = auth.uid() dentro da RPC — user_id
 * nunca vem do navegador); RPCs guest_my_order_* são service_role e
 * recebem só o HASH do token (hashOpaqueToken da Fase 23), com rate
 * limit por IP no mesmo balde guest_lookup da 0014. Token inválido,
 * expirado ou revogado é o mesmo not_found, sem distinguir.
 *
 * Fallback honesto sem a 0017: lista/detalhe do cliente logado leem
 * orders/order_items sob a RLS existente (0002, só os próprios) e
 * mapeiam o status legado; o visitante cai no guest_order_lookup da
 * 0014. Timeline vira só o nascimento do pedido, substituições/info/
 * avaliação vêm vazias e migrationApplied=false — ações novas
 * retornam migration_unavailable, nada é simulado. Notificações são
 * só o centro in-app existente (produtor é trigger da 0017); nenhuma
 * função daqui envia WhatsApp/e-mail/push.
 */

export const MY_ORDERS_MIGRATION_MESSAGE =
  "Meus Pedidos completo (substituições, cancelamento, avaliação e confirmações) requer a migration da Fase 26, ainda não aplicada neste ambiente.";
export const MY_ORDER_NOT_FOUND_MESSAGE =
  "Pedido não encontrado. Confira se você está na conta certa.";
export const GUEST_LINK_INVALID_MESSAGE =
  "Link de acompanhamento inválido ou expirado. Peça um link novo à loja.";

type Db = SupabaseClient<Database>;

interface DbError {
  code?: string;
  message?: string;
}
interface LooseResult<T = unknown> {
  data: T | null;
  error: DbError | null;
  count?: number | null;
}
interface LooseQuery<T = unknown> extends PromiseLike<LooseResult<T>> {
  select(columns?: string, options?: { count?: "exact" }): LooseQuery<T>;
  eq(column: string, value: unknown): LooseQuery<T>;
  order(column: string, options?: { ascending?: boolean }): LooseQuery<T>;
  range(from: number, to: number): LooseQuery<T>;
  limit(count: number): LooseQuery<T>;
  maybeSingle(): PromiseLike<LooseResult<T>>;
}
interface LooseDb {
  from<T = unknown>(table: string): LooseQuery<T>;
  rpc(fn: string, args?: Record<string, Json>): PromiseLike<LooseResult>;
}
const loose = (db: unknown): LooseDb => db as LooseDb;
type Row = Record<string, unknown>;

/** Tabela/coluna/função inexistente (migration ausente ou cache). */
export function isMissingMyOrdersMigrationError(error: DbError | null | undefined): boolean {
  if (!error) return false;
  if (["42P01", "42703", "42883", "PGRST202", "PGRST204", "PGRST205"].includes(error.code ?? ""))
    return true;
  const message = (error.message ?? "").toLowerCase();
  return (
    message.includes("does not exist") ||
    message.includes("could not find the table") ||
    message.includes("could not find the function") ||
    message.includes("could not find the") ||
    message.includes("schema cache")
  );
}

export type MyOrdersErrorCode =
  | "not_found"
  | "migration_unavailable"
  | "rate_limited"
  | "forbidden"
  | "invalid"
  | "conflict"
  | "not_allowed"
  | "already_decided"
  | "already_reviewed"
  | "expired"
  | "unavailable";

export type MyOrdersResult<T> =
  { ok: true; data: T } | { ok: false; error: MyOrdersErrorCode; message: string };

const fail = <T>(error: MyOrdersErrorCode, message: string): MyOrdersResult<T> => ({
  ok: false,
  error,
  message,
});

/** Códigos RAISE das RPCs da 0017 -> erro + mensagem PT. */
const RPC_ERRORS: Record<string, [MyOrdersErrorCode, string]> = {
  forbidden: ["forbidden", "Faça login para ver seus pedidos."],
  order_not_found: ["not_found", MY_ORDER_NOT_FOUND_MESSAGE],
  guest_link_invalid: ["not_found", GUEST_LINK_INVALID_MESSAGE],
  substitution_not_found: ["not_found", "Substituição não encontrada."],
  info_request_not_found: ["not_found", "Confirmação não encontrada."],
  cancellation_request_not_found: ["not_found", "Solicitação de cancelamento não encontrada."],
  invalid_pagination: ["invalid", "Paginação ou filtro inválido."],
  invalid_substitution_decision: ["invalid", "Decisão de substituição inválida."],
  substitute_required: ["invalid", "Não há produto substituto proposto para aprovar."],
  substitution_already_decided: [
    "already_decided",
    "Esta substituição já foi decidida. Recarregue o pedido.",
  ],
  substitution_not_open: ["not_allowed", "Substituições não estão abertas neste estado do pedido."],
  invalid_cancellation_request: ["invalid", "Solicitação de cancelamento inválida."],
  cancellation_not_allowed: [
    "not_allowed",
    "Este pedido não pode mais ser cancelado pelo site. Fale com a loja.",
  ],
  invalid_cancellation_decision: ["invalid", "Decisão de cancelamento inválida."],
  cancellation_already_decided: [
    "already_decided",
    "Esta solicitação já foi decidida. Recarregue o pedido.",
  ],
  invalid_review: ["invalid", "Avaliação inválida. Nota de 1 a 5."],
  review_not_allowed: ["not_allowed", "Você só pode avaliar depois que o pedido for entregue."],
  review_window_closed: ["expired", "O prazo para avaliar este pedido já passou."],
  already_reviewed: ["already_reviewed", "Você já avaliou este pedido. Obrigado!"],
  invalid_info_request: ["invalid", "Pedido de confirmação inválido."],
  invalid_info_response: ["invalid", "Resposta inválida: confirme ou informe a correção."],
  info_request_already_responded: ["already_decided", "Você já respondeu esta confirmação."],
  info_request_not_open: ["not_allowed", "Esta confirmação não está mais aberta."],
  info_request_expired: ["expired", "Esta confirmação venceu. Fale com a loja se ainda precisar."],
  invalid_guest_token: ["invalid", "Link de acompanhamento inválido."],
  idempotency_conflict: [
    "conflict",
    "Esta ação já foi registrada para outro pedido. Recarregue a página.",
  ],
};

function rpcFail<T>(where: string, error: DbError, fallback: string): MyOrdersResult<T> {
  console.error(`[my-orders] ${where}`, error.code ?? "", redactForLog(error.message ?? ""));
  if (isMissingMyOrdersMigrationError(error))
    return fail("migration_unavailable", MY_ORDERS_MIGRATION_MESSAGE);
  const message = error.message ?? "";
  for (const [code, [kind, text]] of Object.entries(RPC_ERRORS))
    if (message.includes(code)) return fail(kind, text);
  return fail("unavailable", fallback);
}

// ---------------------------------------------------------------------------
// Tipos de saída (camelCase; a RPC devolve snake_case)
// ---------------------------------------------------------------------------

export interface MyOrderListItem {
  id: string;
  orderNumber: string;
  status: string;
  operationalStatus: string;
  operationalStatusLabel: string;
  fulfillmentType: string | null;
  deliveryDate: string | null;
  deliverySlot: string | null;
  paymentMethod: string | null;
  total: number;
  itemsCount: number;
  itemsQuantity: number;
  pendingSubstitutions: number;
  pendingInfoRequests: number;
  hasReview: boolean;
  canReview: boolean;
  createdAt: string;
  deliveredAt: string | null;
}

export interface MyOrdersListResult {
  items: MyOrderListItem[];
  total: number;
  limit: number;
  offset: number;
  /** false = fallback legado sem a 0017 (pendências zeradas). */
  migrationApplied: boolean;
}

export interface MyOrderItemView {
  id: string;
  productId: string;
  name: string;
  brand: string | null;
  unit: string | null;
  variantName: string | null;
  quantity: number;
  unitPrice: number;
  subtotal: number;
  saleMode: string;
  estimatedGrams: number | null;
  actualGrams: number | null;
  weightApprovalStatus: string | null;
}

export interface MyOrderTimelineEvent {
  id: string | null;
  type: string;
  label: string;
  fromStatus: string | null;
  toStatus: string | null;
  at: string;
  details: Record<string, string | number | boolean | null>;
}

export interface MyOrderSubstitutionView {
  id: string;
  itemId: string;
  status: MySubstitutionStatus | string;
  preference: string;
  originalName: string;
  originalQty: number;
  originalSubtotalCents: number;
  substituteProductId: string | null;
  substituteName: string | null;
  substituteVariantName: string | null;
  substituteQty: number | null;
  substituteUnitPriceCents: number | null;
  /** Substituto − original, em centavos. Total NÃO muda sozinho. */
  priceDiffCents: number;
  reason: string;
  approvedAction: MySubstitutionApprovedAction | null;
  decisionSource: string | null;
  requestedAt: string;
  decidedAt: string | null;
}

export interface MyOrderInfoRequestView {
  id: string;
  kind: InfoRequestKind | string;
  message: string;
  status: InfoRequestStatus | string;
  confirmed: boolean | null;
  response: string | null;
  expiresAt: string;
  createdAt: string;
  respondedAt: string | null;
}

export interface MyOrderCancellationView {
  id: string;
  status: CancellationRequestStatus | string;
  reason: string | null;
  decisionSource: string | null;
  decisionReason: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface MyOrderReviewView {
  id: string;
  rating: number;
  comment: string | null;
  createdAt: string;
}

export interface MyOrderActions {
  canRequestCancellation: boolean;
  cancellationMode: CancellationMode | null;
  canReview: boolean;
  pendingSubstitutions: number;
  pendingInfoRequests: number;
}

export interface MyOrderDetail {
  id: string;
  orderNumber: string;
  status: string;
  operationalStatus: string;
  operationalStatusLabel: string;
  customerName: string;
  /** null p/ visitante (minimização) e em retirada sem endereço. */
  customerPhone: string | null;
  fulfillmentType: string | null;
  deliveryAddress: string | null;
  deliveryCep: string | null;
  deliveryDate: string | null;
  deliverySlot: string | null;
  deliveryInstructions: string | null;
  substitutionPreference: string | null;
  paymentMethod: string | null;
  subtotal: number;
  deliveryFee: number;
  discount: number;
  total: number;
  notes: string | null;
  createdAt: string;
  updatedAt: string | null;
  confirmedAt: string | null;
  readyAt: string | null;
  dispatchedAt: string | null;
  deliveredAt: string | null;
  cancelledAt: string | null;
  items: MyOrderItemView[];
  timeline: MyOrderTimelineEvent[];
  substitutions: MyOrderSubstitutionView[];
  infoRequests: MyOrderInfoRequestView[];
  cancellationRequests: MyOrderCancellationView[];
  review: MyOrderReviewView | null;
  guestLink: { active: boolean; expiresAt: string | null };
  actions: MyOrderActions;
  /** false = fallback sem a 0017; ações novas indisponíveis. */
  migrationApplied: boolean;
}

export interface SubstitutionDecisionResult {
  duplicate: boolean;
  substitutionId: string;
  orderId: string;
  status: string;
  approvedAction: string | null;
  priceDiffCents: number;
  requiresFinancialApproval: boolean;
  totalChanged: false;
  nextStep: string | null;
  operationalStatus: string | null;
}

export interface CancellationRequestResult {
  duplicate: boolean;
  requestId: string;
  orderId: string;
  status: string;
  decisionSource: string | null;
  nextStep: string | null;
  operationalStatus: string | null;
}

export interface ReviewResult {
  duplicate: boolean;
  reviewId: string;
  orderId: string;
  rating: number;
  comment: string | null;
  createdAt: string;
}

export interface InfoResponseResult {
  duplicate: boolean;
  requestId: string;
  orderId: string;
  kind: string;
  status: string;
  confirmed: boolean | null;
  respondedAt: string | null;
}

export interface GuestLinkResult {
  duplicate: boolean;
  orderId: string;
  guestLinkActive: boolean;
  expiresAt: string | null;
  revokedAt: string | null;
  /** Token em claro, SÓ na rotação e uma única vez. */
  guestToken?: string;
}

export interface AdminInfoRequestResult {
  duplicate: boolean;
  requestId: string;
  orderId: string;
  kind: string | null;
  status: string;
  expiresAt: string | null;
}

// ---------------------------------------------------------------------------
// Mappers puros (testados): jsonb da RPC / linha legada -> saída.
// Campo interno que vaze da RPC (nota, ator, hash) é descartado aqui
// por construção: só os campos listados atravessam.
// ---------------------------------------------------------------------------

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const num = (v: unknown): number => (typeof v === "number" ? v : Number(v ?? 0) || 0);
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : num(v));
const bool = (v: unknown): boolean => v === true;
const arr = (v: unknown): Row[] => (Array.isArray(v) ? (v as Row[]) : []);

export function mapMyOrderListItem(raw: Row): MyOrderListItem {
  const operational = str(raw["operational_status"]) ?? "received";
  return {
    id: String(raw["id"]),
    orderNumber: String(raw["order_number"] ?? ""),
    status: String(raw["status"] ?? ""),
    operationalStatus: operational,
    operationalStatusLabel: opsStatusLabel(operational),
    fulfillmentType: str(raw["fulfillment_type"]),
    deliveryDate: str(raw["delivery_date"]),
    deliverySlot: str(raw["delivery_slot"]),
    paymentMethod: str(raw["payment_method"]),
    total: num(raw["total"]),
    itemsCount: num(raw["items_count"]),
    itemsQuantity: num(raw["items_quantity"]),
    pendingSubstitutions: num(raw["pending_substitutions"]),
    pendingInfoRequests: num(raw["pending_info_requests"]),
    hasReview: bool(raw["has_review"]),
    canReview: bool(raw["can_review"]),
    createdAt: String(raw["created_at"] ?? ""),
    deliveredAt: str(raw["delivered_at"]),
  };
}

export function mapMyOrderDetail(raw: unknown, migrationApplied = true): MyOrderDetail | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Row;
  if (!str(r["id"]) || !str(r["order_number"])) return null;
  const operational = str(r["operational_status"]) ?? "received";
  const actions = (r["actions"] ?? {}) as Row;
  const guestLink = (r["guest_link"] ?? {}) as Row;
  const review = (r["review"] ?? null) as Row | null;
  return {
    id: String(r["id"]),
    orderNumber: String(r["order_number"]),
    status: String(r["status"] ?? ""),
    operationalStatus: operational,
    operationalStatusLabel: opsStatusLabel(operational),
    customerName: String(r["customer_name"] ?? ""),
    customerPhone: str(r["customer_phone"]),
    fulfillmentType: str(r["fulfillment_type"]),
    deliveryAddress: str(r["delivery_address"]),
    deliveryCep: str(r["delivery_cep"]),
    deliveryDate: str(r["delivery_date"]),
    deliverySlot: str(r["delivery_slot"]),
    deliveryInstructions: str(r["delivery_instructions"]),
    substitutionPreference: str(r["substitution_preference"]),
    paymentMethod: str(r["payment_method"]),
    subtotal: num(r["subtotal"]),
    deliveryFee: num(r["delivery_fee"]),
    discount: num(r["discount"]),
    total: num(r["total"]),
    notes: str(r["notes"]),
    createdAt: String(r["created_at"] ?? ""),
    updatedAt: str(r["updated_at"]),
    confirmedAt: str(r["confirmed_at"]),
    readyAt: str(r["ready_at"]),
    dispatchedAt: str(r["dispatched_at"]),
    deliveredAt: str(r["delivered_at"]),
    cancelledAt: str(r["cancelled_at"]),
    items: arr(r["items"]).map((i) => ({
      id: String(i["id"] ?? ""),
      productId: String(i["product_id"] ?? ""),
      name: String(i["name"] ?? i["product_name"] ?? ""),
      brand: str(i["brand"] ?? i["product_brand"]),
      unit: str(i["unit"] ?? i["product_unit"]),
      variantName: str(i["variant_name"]),
      quantity: num(i["quantity"]),
      unitPrice: num(i["unit_price"]),
      subtotal: num(i["subtotal"]),
      saleMode: String(i["sale_mode"] ?? "unit"),
      estimatedGrams: numOrNull(i["estimated_grams"]),
      actualGrams: numOrNull(i["actual_grams"]),
      weightApprovalStatus: str(i["weight_approval_status"]),
    })),
    timeline: arr(r["timeline"]).map((e) => ({
      id: str(e["id"]),
      type: String(e["type"] ?? ""),
      label: String(e["label"] ?? "Pedido atualizado"),
      fromStatus: str(e["from_status"]),
      toStatus: str(e["to_status"]),
      at: String(e["at"] ?? ""),
      details: Object.fromEntries(
        Object.entries(
          e["details"] && typeof e["details"] === "object"
            ? (e["details"] as Record<string, unknown>)
            : {},
        ).filter(
          ([, v]) =>
            v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean",
        ),
      ) as Record<string, string | number | boolean | null>,
    })),
    substitutions: arr(r["substitutions"]).map((s) => ({
      id: String(s["id"] ?? ""),
      itemId: String(s["item_id"] ?? ""),
      status: String(s["status"] ?? ""),
      preference: String(s["preference"] ?? ""),
      originalName: String(s["original_name"] ?? ""),
      originalQty: num(s["original_qty"]),
      originalSubtotalCents: num(s["original_subtotal_cents"]),
      substituteProductId: str(s["substitute_product_id"]),
      substituteName: str(s["substitute_name"]),
      substituteVariantName: str(s["substitute_variant_name"]),
      substituteQty: numOrNull(s["substitute_qty"]),
      substituteUnitPriceCents: numOrNull(s["substitute_unit_price_cents"]),
      priceDiffCents: num(s["price_diff_cents"]),
      reason: String(s["reason"] ?? ""),
      approvedAction: str(s["approved_action"]) as MySubstitutionApprovedAction | null,
      decisionSource: str(s["decision_source"]),
      requestedAt: String(s["requested_at"] ?? ""),
      decidedAt: str(s["decided_at"]),
    })),
    infoRequests: arr(r["info_requests"]).map((x) => ({
      id: String(x["id"] ?? ""),
      kind: String(x["kind"] ?? "other"),
      message: String(x["message"] ?? ""),
      status: String(x["status"] ?? "pending"),
      confirmed: typeof x["confirmed"] === "boolean" ? x["confirmed"] : null,
      response: str(x["response"]),
      expiresAt: String(x["expires_at"] ?? ""),
      createdAt: String(x["created_at"] ?? ""),
      respondedAt: str(x["responded_at"]),
    })),
    cancellationRequests: arr(r["cancellation_requests"]).map((c) => ({
      id: String(c["id"] ?? ""),
      status: String(c["status"] ?? "pending"),
      reason: str(c["reason"]),
      decisionSource: str(c["decision_source"]),
      decisionReason: str(c["decision_reason"]),
      createdAt: String(c["created_at"] ?? ""),
      decidedAt: str(c["decided_at"]),
    })),
    review: review
      ? {
          id: String(review["id"] ?? ""),
          rating: num(review["rating"]),
          comment: str(review["comment"]),
          createdAt: String(review["created_at"] ?? ""),
        }
      : null,
    guestLink: {
      active: bool(guestLink["active"]),
      expiresAt: str(guestLink["expires_at"]),
    },
    actions: {
      canRequestCancellation: bool(actions["can_request_cancellation"]),
      cancellationMode: str(actions["cancellation_mode"]) as CancellationMode | null,
      canReview: bool(actions["can_review"]),
      pendingSubstitutions: num(actions["pending_substitutions"]),
      pendingInfoRequests: num(actions["pending_info_requests"]),
    },
    migrationApplied,
  };
}

const mapSubstitutionDecision = (raw: Row): SubstitutionDecisionResult => ({
  duplicate: bool(raw["duplicate"]),
  substitutionId: String(raw["substitution_id"] ?? ""),
  orderId: String(raw["order_id"] ?? ""),
  status: String(raw["status"] ?? ""),
  approvedAction: str(raw["approved_action"]),
  priceDiffCents: num(raw["price_diff_cents"]),
  requiresFinancialApproval: bool(raw["requires_financial_approval"]),
  totalChanged: false,
  nextStep: str(raw["next_step"]),
  operationalStatus: str(raw["operational_status"]),
});

const mapCancellation = (raw: Row): CancellationRequestResult => ({
  duplicate: bool(raw["duplicate"]),
  requestId: String(raw["request_id"] ?? ""),
  orderId: String(raw["order_id"] ?? ""),
  status: String(raw["status"] ?? ""),
  decisionSource: str(raw["decision_source"]),
  nextStep: str(raw["next_step"]),
  operationalStatus: str(raw["operational_status"]),
});

const mapReview = (raw: Row): ReviewResult => ({
  duplicate: bool(raw["duplicate"]),
  reviewId: String(raw["review_id"] ?? ""),
  orderId: String(raw["order_id"] ?? ""),
  rating: num(raw["rating"]),
  comment: str(raw["comment"]),
  createdAt: String(raw["created_at"] ?? ""),
});

const mapInfoResponse = (raw: Row): InfoResponseResult => ({
  duplicate: bool(raw["duplicate"]),
  requestId: String(raw["request_id"] ?? ""),
  orderId: String(raw["order_id"] ?? ""),
  kind: String(raw["kind"] ?? "other"),
  status: String(raw["status"] ?? ""),
  confirmed: typeof raw["confirmed"] === "boolean" ? raw["confirmed"] : null,
  respondedAt: str(raw["responded_at"]),
});

const mapGuestLink = (raw: Row): GuestLinkResult => ({
  duplicate: bool(raw["duplicate"]),
  orderId: String(raw["order_id"] ?? ""),
  guestLinkActive: bool(raw["guest_link_active"]),
  expiresAt: str(raw["expires_at"]),
  revokedAt: str(raw["revoked_at"]),
});

// ---------------------------------------------------------------------------
// Fallback sem a 0017: orders/order_items sob RLS do próprio cliente.
// Colunas novas (0014/0016) são tentadas e, se faltarem, a leitura
// recua p/ o legado da 0002. Ações novas NÃO têm fallback.
// ---------------------------------------------------------------------------

const ORDER_COLUMNS_FULL =
  "id, order_number, status, operational_status, customer_name, customer_phone, fulfillment_type, delivery_address, delivery_cep, delivery_date, delivery_slot, delivery_instructions, substitution_preference, payment_method, subtotal, delivery_fee, discount, total, notes, created_at, updated_at, confirmed_at, ready_at, dispatched_at, delivered_at, cancelled_at";
const ORDER_COLUMNS_LEGACY =
  "id, order_number, status, customer_name, customer_phone, delivery_address, delivery_date, delivery_slot, subtotal, delivery_fee, discount, total, payment_method, notes, created_at, updated_at";
const ITEM_COLUMNS_FULL =
  "id, product_id, product_name, product_brand, product_unit, variant_name, quantity, unit_price, subtotal, sale_mode, estimated_grams, actual_grams, weight_approval_status";
const ITEM_COLUMNS_LEGACY =
  "id, product_id, product_name, product_brand, product_unit, quantity, unit_price, subtotal";

/** Linha legada -> detalhe honesto (timeline só do nascimento). */
export function mapLegacyOrderDetail(order: Row, items: Row[], includePii: boolean): MyOrderDetail {
  const operational =
    str(order["operational_status"]) ?? legacyToOps(str(order["status"])) ?? "received";
  const createdAt = String(order["created_at"] ?? "");
  const detail = mapMyOrderDetail(
    {
      ...order,
      operational_status: operational,
      customer_phone: includePii ? order["customer_phone"] : null,
      delivery_address: includePii ? order["delivery_address"] : null,
      delivery_cep: includePii ? order["delivery_cep"] : null,
      items,
      timeline: [
        {
          id: null,
          type: "order.created",
          label: "Pedido recebido",
          from_status: null,
          to_status: "received",
          at: createdAt,
          details: {},
        },
      ],
      substitutions: [],
      info_requests: [],
      cancellation_requests: [],
      review: null,
      guest_link: { active: false, expires_at: null },
      actions: {
        // Sem a 0017 nenhuma ação nova existe: não prometer botão
        // que o servidor recusaria.
        can_request_cancellation: false,
        cancellation_mode: null,
        can_review: false,
        pending_substitutions: 0,
        pending_info_requests: 0,
      },
    },
    false,
  );
  // mapMyOrderDetail só devolve null sem id/order_number, que a linha
  // do banco sempre tem.
  return detail as MyOrderDetail;
}

async function fallbackList(
  db: Db,
  userId: string,
  data: {
    limit: number;
    offset: number;
    operational_status?: string | undefined;
  },
): Promise<MyOrdersResult<MyOrdersListResult>> {
  let res = await loose(db)
    .from<Row[]>("orders")
    .select(ORDER_COLUMNS_FULL, { count: "exact" })
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .range(data.offset, data.offset + data.limit - 1);
  if (res.error && isMissingMyOrdersMigrationError(res.error)) {
    res = await loose(db)
      .from<Row[]>("orders")
      .select(ORDER_COLUMNS_LEGACY, { count: "exact" })
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .range(data.offset, data.offset + data.limit - 1);
  }
  if (res.error) return rpcFail("fallbackList", res.error, "Não foi possível listar seus pedidos.");
  const rows = res.data ?? [];
  const items = rows
    .map((row) => {
      const operational =
        str(row["operational_status"]) ?? legacyToOps(str(row["status"])) ?? "received";
      return mapMyOrderListItem({
        ...row,
        operational_status: operational,
        items_count: 0,
        items_quantity: 0,
        pending_substitutions: 0,
        pending_info_requests: 0,
        has_review: false,
        can_review: false,
      });
    })
    .filter(
      (item) => !data.operational_status || item.operationalStatus === data.operational_status,
    );
  return {
    ok: true,
    data: {
      items,
      total: res.count ?? items.length,
      limit: data.limit,
      offset: data.offset,
      migrationApplied: false,
    },
  };
}

async function fallbackGet(
  db: Db,
  userId: string,
  orderId: string,
): Promise<MyOrdersResult<MyOrderDetail>> {
  let res = await loose(db)
    .from<Row>("orders")
    .select(ORDER_COLUMNS_FULL)
    .eq("id", orderId)
    .eq("user_id", userId)
    .maybeSingle();
  if (res.error && isMissingMyOrdersMigrationError(res.error)) {
    res = await loose(db)
      .from<Row>("orders")
      .select(ORDER_COLUMNS_LEGACY)
      .eq("id", orderId)
      .eq("user_id", userId)
      .maybeSingle();
  }
  if (res.error) return rpcFail("fallbackGet", res.error, "Não foi possível abrir o pedido.");
  if (!res.data) return fail("not_found", MY_ORDER_NOT_FOUND_MESSAGE);
  let itemsRes = await loose(db)
    .from<Row[]>("order_items")
    .select(ITEM_COLUMNS_FULL)
    .eq("order_id", orderId);
  if (itemsRes.error && isMissingMyOrdersMigrationError(itemsRes.error)) {
    itemsRes = await loose(db)
      .from<Row[]>("order_items")
      .select(ITEM_COLUMNS_LEGACY)
      .eq("order_id", orderId);
  }
  return {
    ok: true,
    data: mapLegacyOrderDetail(res.data, itemsRes.data ?? [], true),
  };
}

/** guest_order_lookup (0014) -> detalhe, p/ quando a 0017 falta. */
export function mapGuestLookupDetail(raw: Row): MyOrderDetail {
  const items = arr(raw["items"]).map((i) => ({
    id: "",
    product_id: i["product_id"],
    product_name: i["name"],
    product_brand: null,
    product_unit: null,
    variant_name: i["variant_name"],
    quantity: i["quantity"],
    unit_price: i["unit_price"],
    subtotal: i["subtotal"],
    sale_mode: i["sale_mode"],
    estimated_grams: i["estimated_grams"],
    actual_grams: null,
    weight_approval_status: null,
  }));
  return mapLegacyOrderDetail(
    { ...raw, customer_phone: null, delivery_address: null },
    items,
    false,
  );
}

// Reexporta os helpers puros p/ a UI não importar dois módulos.
export { canRequestCancellation, canReviewOrder };

// ---------------------------------------------------------------------------
// Cliente autenticado (requireSupabaseAuth; RPC confere o dono)
// ---------------------------------------------------------------------------

export const listMyOrders = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: ListMyOrdersInput) => parseOrThrow(listMyOrdersSchema, d ?? {}))
  .handler(async ({ data, context }): Promise<MyOrdersResult<MyOrdersListResult>> => {
    const { data: res, error } = await loose(context.supabase).rpc("my_orders_list", {
      _limit: data.limit,
      _offset: data.offset,
      _operational_status: data.operational_status ?? null,
    });
    if (error) {
      if (isMissingMyOrdersMigrationError(error))
        return fallbackList(context.supabase, context.userId, data);
      return rpcFail("listMyOrders", error, "Não foi possível listar seus pedidos.");
    }
    const r = (res ?? {}) as Row;
    return {
      ok: true,
      data: {
        items: arr(r["items"]).map(mapMyOrderListItem),
        total: num(r["total"]),
        limit: num(r["limit"]) || data.limit,
        offset: num(r["offset"]),
        migrationApplied: true,
      },
    };
  });

export const getMyOrder = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: GetMyOrderInput) => parseOrThrow(getMyOrderSchema, d))
  .handler(async ({ data, context }): Promise<MyOrdersResult<MyOrderDetail>> => {
    const { data: res, error } = await loose(context.supabase).rpc("my_orders_get", {
      _order_id: data.order_id,
    });
    if (error) {
      if (isMissingMyOrdersMigrationError(error))
        return fallbackGet(context.supabase, context.userId, data.order_id);
      return rpcFail("getMyOrder", error, "Não foi possível abrir o pedido.");
    }
    const detail = mapMyOrderDetail(res);
    if (!detail) return fail("not_found", MY_ORDER_NOT_FOUND_MESSAGE);
    return { ok: true, data: detail };
  });

async function authAction<T>(
  db: Db,
  where: string,
  fn: string,
  args: Record<string, Json>,
  map: (raw: Row) => T,
  fallbackMessage: string,
): Promise<MyOrdersResult<T>> {
  const { data: res, error } = await loose(db).rpc(fn, args);
  if (error) return rpcFail(where, error, fallbackMessage);
  return { ok: true, data: map((res ?? {}) as Row) };
}

export const decideMySubstitution = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: DecideMySubstitutionInput) => parseOrThrow(decideMySubstitutionSchema, d))
  .handler(async ({ data, context }): Promise<MyOrdersResult<SubstitutionDecisionResult>> =>
    authAction(
      context.supabase,
      "decideMySubstitution",
      "my_orders_decide_substitution",
      {
        _order_id: data.order_id,
        _substitution_id: data.substitution_id,
        _decision: data.decision,
        _approved_action: data.approved_action ?? null,
        _reason: data.reason ?? null,
        _idempotency_key: data.idempotency_key,
      },
      mapSubstitutionDecision,
      "Não foi possível registrar sua decisão.",
    ),
  );

export const requestMyCancellation = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: RequestMyCancellationInput) => parseOrThrow(requestMyCancellationSchema, d))
  .handler(async ({ data, context }): Promise<MyOrdersResult<CancellationRequestResult>> =>
    authAction(
      context.supabase,
      "requestMyCancellation",
      "my_orders_request_cancellation",
      {
        _order_id: data.order_id,
        _reason: data.reason ?? null,
        _idempotency_key: data.idempotency_key,
      },
      mapCancellation,
      "Não foi possível solicitar o cancelamento.",
    ),
  );

export const reviewMyOrder = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: ReviewMyOrderInput) => parseOrThrow(reviewMyOrderSchema, d))
  .handler(async ({ data, context }): Promise<MyOrdersResult<ReviewResult>> =>
    authAction(
      context.supabase,
      "reviewMyOrder",
      "my_orders_review_order",
      {
        _order_id: data.order_id,
        _rating: data.rating,
        _comment: data.comment ?? null,
        _idempotency_key: data.idempotency_key,
      },
      mapReview,
      "Não foi possível enviar sua avaliação.",
    ),
  );

export const respondMyInfoRequest = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: RespondMyInfoRequestInput) => parseOrThrow(respondMyInfoRequestSchema, d))
  .handler(async ({ data, context }): Promise<MyOrdersResult<InfoResponseResult>> =>
    authAction(
      context.supabase,
      "respondMyInfoRequest",
      "my_orders_respond_info_request",
      {
        _order_id: data.order_id,
        _request_id: data.request_id,
        _confirmed: data.confirmed,
        _response: data.response ?? null,
        _idempotency_key: data.idempotency_key,
      },
      mapInfoResponse,
      "Não foi possível enviar sua confirmação.",
    ),
  );

export const revokeMyGuestToken = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: RevokeMyGuestTokenInput) => parseOrThrow(revokeMyGuestTokenSchema, d))
  .handler(async ({ data, context }): Promise<MyOrdersResult<GuestLinkResult>> =>
    authAction(
      context.supabase,
      "revokeMyGuestToken",
      "my_orders_revoke_guest_token",
      { _order_id: data.order_id },
      mapGuestLink,
      "Não foi possível revogar o link.",
    ),
  );

/**
 * Gera link novo de acompanhamento (invalida o anterior). O token em
 * claro volta UMA vez nesta resposta; no banco fica só o SHA-256.
 */
export const rotateMyGuestToken = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: RotateMyGuestTokenInput) => parseOrThrow(rotateMyGuestTokenSchema, d))
  .handler(async ({ data, context }): Promise<MyOrdersResult<GuestLinkResult>> => {
    const token = generateOpaqueToken();
    const result = await authAction(
      context.supabase,
      "rotateMyGuestToken",
      "my_orders_rotate_guest_token",
      {
        _order_id: data.order_id,
        _new_guest_token_hash: await hashOpaqueToken(token),
        _valid_days: data.valid_days,
      },
      mapGuestLink,
      "Não foi possível gerar um link novo.",
    );
    if (!result.ok) return result;
    return { ok: true, data: { ...result.data, guestToken: token } };
  });

// ---------------------------------------------------------------------------
// Visitante pelo token (service_role + hash + rate limit; sem login)
// ---------------------------------------------------------------------------

async function guestAction<T>(
  where: string,
  token: string,
  fn: string,
  args: Record<string, Json>,
  map: (raw: Row) => T,
  fallbackMessage: string,
): Promise<MyOrdersResult<T>> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  // Balde próprio das ações (separado da leitura/polling e do
  // guestOrderLookup da Fase 23, que compartilham a ação guest_lookup).
  const rate = await checkCheckoutRateLimit(
    supabaseAdmin,
    "guest_lookup",
    `my-orders-action:${requestIpMaterial()}`,
    30,
    600,
  );
  if (!rate.allowed) return fail("rate_limited", RATE_LIMITED_MESSAGE);
  const { data: res, error } = await loose(supabaseAdmin).rpc(fn, {
    _guest_token_hash: await hashOpaqueToken(token),
    ...args,
  });
  if (error) return rpcFail(where, error, fallbackMessage);
  return { ok: true, data: map((res ?? {}) as Row) };
}

export const getGuestMyOrder = createServerFn({ method: "POST" })
  .inputValidator((d: GetGuestMyOrderInput) => parseOrThrow(getGuestMyOrderSchema, d))
  .handler(async ({ data }): Promise<MyOrdersResult<MyOrderDetail>> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    // Leitura com polling da tela (15s = 40/10min): limite folgado,
    // token tem 256 bits — o limite é antiabuso, não a defesa do link.
    const rate = await checkCheckoutRateLimit(
      supabaseAdmin,
      "guest_lookup",
      `my-orders-get:${requestIpMaterial()}`,
      120,
      600,
    );
    if (!rate.allowed) return fail("rate_limited", RATE_LIMITED_MESSAGE);
    const hash = await hashOpaqueToken(data.token);
    const { data: res, error } = await loose(supabaseAdmin).rpc("guest_my_order_get", {
      _guest_token_hash: hash,
    });
    if (error) {
      if (!isMissingMyOrdersMigrationError(error))
        return rpcFail("getGuestMyOrder", error, GUEST_LINK_INVALID_MESSAGE);
      // Sem a 0017: acompanhamento legado da 0014 (sem ações novas).
      const legacy = await loose(supabaseAdmin).rpc("guest_order_lookup", {
        _guest_token_hash: hash,
      });
      if (legacy.error)
        return rpcFail("getGuestMyOrder:legacy", legacy.error, GUEST_LINK_INVALID_MESSAGE);
      if (!legacy.data) return fail("not_found", GUEST_LINK_INVALID_MESSAGE);
      return {
        ok: true,
        data: mapGuestLookupDetail(legacy.data as Row),
      };
    }
    const detail = mapMyOrderDetail(res);
    if (!detail) return fail("not_found", GUEST_LINK_INVALID_MESSAGE);
    return { ok: true, data: detail };
  });

export const decideGuestSubstitution = createServerFn({ method: "POST" })
  .inputValidator((d: DecideGuestSubstitutionInput) =>
    parseOrThrow(decideGuestSubstitutionSchema, d),
  )
  .handler(async ({ data }): Promise<MyOrdersResult<SubstitutionDecisionResult>> =>
    guestAction(
      "decideGuestSubstitution",
      data.token,
      "guest_my_order_decide_substitution",
      {
        _substitution_id: data.substitution_id,
        _decision: data.decision,
        _approved_action: data.approved_action ?? null,
        _reason: data.reason ?? null,
        _idempotency_key: data.idempotency_key,
      },
      mapSubstitutionDecision,
      "Não foi possível registrar sua decisão.",
    ),
  );

export const requestGuestCancellation = createServerFn({ method: "POST" })
  .inputValidator((d: RequestGuestCancellationInput) =>
    parseOrThrow(requestGuestCancellationSchema, d),
  )
  .handler(async ({ data }): Promise<MyOrdersResult<CancellationRequestResult>> =>
    guestAction(
      "requestGuestCancellation",
      data.token,
      "guest_my_order_request_cancellation",
      {
        _reason: data.reason ?? null,
        _idempotency_key: data.idempotency_key,
      },
      mapCancellation,
      "Não foi possível solicitar o cancelamento.",
    ),
  );

export const reviewGuestOrder = createServerFn({ method: "POST" })
  .inputValidator((d: ReviewGuestOrderInput) => parseOrThrow(reviewGuestOrderSchema, d))
  .handler(async ({ data }): Promise<MyOrdersResult<ReviewResult>> =>
    guestAction(
      "reviewGuestOrder",
      data.token,
      "guest_my_order_review",
      {
        _rating: data.rating,
        _comment: data.comment ?? null,
        _idempotency_key: data.idempotency_key,
      },
      mapReview,
      "Não foi possível enviar sua avaliação.",
    ),
  );

export const respondGuestInfoRequest = createServerFn({ method: "POST" })
  .inputValidator((d: RespondGuestInfoRequestInput) =>
    parseOrThrow(respondGuestInfoRequestSchema, d),
  )
  .handler(async ({ data }): Promise<MyOrdersResult<InfoResponseResult>> =>
    guestAction(
      "respondGuestInfoRequest",
      data.token,
      "guest_my_order_respond_info",
      {
        _request_id: data.request_id,
        _confirmed: data.confirmed,
        _response: data.response ?? null,
        _idempotency_key: data.idempotency_key,
      },
      mapInfoResponse,
      "Não foi possível enviar sua confirmação.",
    ),
  );

export const revokeGuestTokenByToken = createServerFn({ method: "POST" })
  .inputValidator((d: RevokeGuestTokenByTokenInput) =>
    parseOrThrow(revokeGuestTokenByTokenSchema, d),
  )
  .handler(async ({ data }): Promise<MyOrdersResult<GuestLinkResult>> =>
    guestAction(
      "revokeGuestTokenByToken",
      data.token,
      "guest_my_order_revoke_token",
      {},
      mapGuestLink,
      "Não foi possível revogar o link.",
    ),
  );

// ---------------------------------------------------------------------------
// Lado da loja (admin conferido dentro da RPC; aqui só exige login)
// ---------------------------------------------------------------------------

export const adminRequestOrderInfo = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: AdminRequestOrderInfoInput) => parseOrThrow(adminRequestOrderInfoSchema, d))
  .handler(async ({ data, context }): Promise<MyOrdersResult<AdminInfoRequestResult>> =>
    authAction(
      context.supabase,
      "adminRequestOrderInfo",
      "admin_request_order_info",
      {
        _order_id: data.order_id,
        _kind: data.kind,
        _message: data.message,
        _idempotency_key: data.idempotency_key,
        _expires_at: data.expires_at ?? null,
      },
      (raw) => ({
        duplicate: bool(raw["duplicate"]),
        requestId: String(raw["request_id"] ?? ""),
        orderId: String(raw["order_id"] ?? ""),
        kind: str(raw["kind"]),
        status: String(raw["status"] ?? ""),
        expiresAt: str(raw["expires_at"]),
      }),
      "Não foi possível pedir a confirmação ao cliente.",
    ),
  );

export const adminCancelOrderInfoRequest = createServerFn({
  method: "POST",
})
  .middleware([requireSupabaseAuth])
  .inputValidator((d: AdminCancelOrderInfoRequestInput) =>
    parseOrThrow(adminCancelOrderInfoRequestSchema, d),
  )
  .handler(async ({ data, context }): Promise<MyOrdersResult<AdminInfoRequestResult>> =>
    authAction(
      context.supabase,
      "adminCancelOrderInfoRequest",
      "admin_cancel_order_info_request",
      { _request_id: data.request_id },
      (raw) => ({
        duplicate: bool(raw["duplicate"]),
        requestId: String(raw["request_id"] ?? ""),
        orderId: String(raw["order_id"] ?? ""),
        kind: str(raw["kind"]),
        status: String(raw["status"] ?? ""),
        expiresAt: str(raw["expires_at"]),
      }),
      "Não foi possível cancelar o pedido de confirmação.",
    ),
  );

export const adminDecideCancellationRequest = createServerFn({
  method: "POST",
})
  .middleware([requireSupabaseAuth])
  .inputValidator((d: AdminDecideCancellationRequestInput) =>
    parseOrThrow(adminDecideCancellationRequestSchema, d),
  )
  .handler(async ({ data, context }): Promise<MyOrdersResult<CancellationRequestResult>> =>
    authAction(
      context.supabase,
      "adminDecideCancellationRequest",
      "admin_decide_cancellation_request",
      {
        _request_id: data.request_id,
        _decision: data.decision,
        _reason: data.reason ?? null,
      },
      mapCancellation,
      "Não foi possível decidir o cancelamento.",
    ),
  );
