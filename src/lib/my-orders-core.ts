/**
 * Núcleo puro de "Meus pedidos" (Fase 26) — sem React, sem rede.
 *
 * Regras do lado do cliente: tipo do pedido SEM notas internas/custo/
 * responsável, filtros (período, situação, andamento × histórico),
 * timeline só com estados e horários registrados (nunca previsão ou
 * localização inventadas), recompra contra o catálogo atual, cancelamento,
 * avaliação pós-entrega, decisão de substituição pendente, alterações de
 * valor e formatação do número do pedido.
 *
 * Valores monetários em reais (number), como `orders.total`/`unit_price`
 * no banco; comparações de preço são feitas em centavos inteiros.
 * O servidor continua sendo a autoridade: este core orienta a UI e
 * precisa ser revalidado nas RPCs (cancelar, decidir substituição etc.).
 */
import type { Product } from "@/data/products";
import { effectiveUnitPrice, type CartLine } from "@/lib/cart-core";
import {
  isOpsStatus,
  legacyToOps,
  type FulfillmentType,
  type OpsStatus,
} from "@/lib/order-ops-core";
import {
  findVariant,
  getSaleMode,
  getVariants,
  getWeightConfig,
  isVariantAvailable,
  maxWeightQty,
  minWeightQty,
} from "@/lib/product-sale";

export type { FulfillmentType, OpsStatus };

// ---------------------------------------------------------------------------
// Tipos do pedido do cliente (sem nada interno)
// ---------------------------------------------------------------------------

export type CustomerOrderItem = {
  id: string;
  productId: string;
  variantId: string | null;
  name: string;
  brand: string | null;
  variantName: string | null;
  imageUrl: string | null;
  /** Unidades; no modo peso, número de pacotes/porções. */
  quantity: number;
  /** Preço snapshot por unidade (no peso: por pacote estimado). */
  unitPrice: number | null;
  subtotal: number | null;
  saleMode: "unit" | "weight";
  /** Gramas estimadas POR pacote (como `order_items.estimated_grams`). */
  estimatedGrams: number | null;
  /** Gramas reais separadas POR pacote, quando registradas. */
  actualGrams: number | null;
  weightApprovalStatus: string | null;
};

export type SubstitutionStatus = "pending" | "approved" | "rejected" | (string & {});

export type CustomerSubstitution = {
  id: string;
  orderItemId: string;
  status: SubstitutionStatus;
  /** "substitute" troca o item; "removal" só remove. Null = não registrado. */
  action: "substitute" | "removal" | null;
  /** O cliente precisa aprovar/recusar? (preferência contact_me) */
  decisionRequired: boolean;
  original: {
    productId: string | null;
    name: string | null;
    quantity: number | null;
    unitPrice: number | null;
  };
  substitute: {
    productId: string | null;
    variantId: string | null;
    name: string | null;
    variantName: string | null;
    quantity: number | null;
    unitPrice: number | null;
  } | null;
  /** Diferença registrada (substituto − original); null = desconhecida. */
  priceDifference: number | null;
  requestedAt: string | null;
  decidedAt: string | null;
};

export type CustomerOrderEvent = {
  id: string | null;
  status: OpsStatus | null;
  rawStatus: string | null;
  /** Horário registrado da transição; null = não registrado (não inventar). */
  occurredAt: string | null;
};

export type CustomerOrderReview = {
  rating: number;
  comment: string | null;
  createdAt: string | null;
};

export type OrderValueAdjustment = {
  id: string;
  kind: "substitution" | "weight" | "discount" | "delivery_fee" | "refund" | "other";
  label: string | null;
  /** Valor com sinal (positivo aumenta o total). */
  amount: number;
  status: "pending" | "applied" | "rejected";
  createdAt: string | null;
};

/**
 * Pedido como o cliente pode ver. Não há campo para nota interna, custo,
 * responsável, prioridade ou ator de evento — `normalizeCustomerOrder`
 * descarta tudo isso mesmo se a linha do servidor trouxer.
 */
export type CustomerOrder = {
  id: string;
  orderNumber: string | null;
  storeName: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  /** Estado operacional normalizado; null = legado desconhecido/sem estado. */
  status: OpsStatus | null;
  rawStatus: string | null;
  fulfillment: FulfillmentType | null;
  /** Data agendada registrada (yyyy-mm-dd); null = sem agendamento. */
  scheduledDate: string | null;
  /** Faixa agendada registrada (rótulo/id da faixa); null = sem faixa. */
  scheduledSlot: string | null;
  deliveryAddress: string | null;
  deliveryInstructions: string | null;
  /** Observação do próprio cliente (nunca a nota interna da equipe). */
  customerNote: string | null;
  substitutionPreference: string | null;
  paymentMethod: string | null;
  /** Status financeiro, separado do operacional (Fase 24). */
  paymentStatus: string | null;
  items: CustomerOrderItem[];
  substitutions: CustomerSubstitution[];
  events: CustomerOrderEvent[];
  adjustments: OrderValueAdjustment[];
  subtotal: number | null;
  deliveryFee: number | null;
  discount: number | null;
  total: number | null;
  deliveredAt: string | null;
  cancelledAt: string | null;
  review: CustomerOrderReview | null;
};

// ---------------------------------------------------------------------------
// Normalização tolerante (pedido novo, legado e local antigo)
// ---------------------------------------------------------------------------

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);
const pick = (r: Raw, ...keys: string[]): unknown => {
  for (const k of keys) if (r[k] !== undefined && r[k] !== null) return r[k];
  return undefined;
};
const str = (...values: unknown[]): string | null => {
  for (const v of values) if (typeof v === "string" && v.trim()) return v.trim();
  for (const v of values) if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
};
const num = (...values: unknown[]): number | null => {
  for (const v of values) {
    if (v === null || v === undefined || v === "") continue;
    const n = typeof v === "string" ? Number(v.replace(/\s/g, "").replace(",", ".")) : Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
};
const posInt = (...values: unknown[]): number | null => {
  const n = num(...values);
  return n !== null && n > 0 ? Math.round(n) : null;
};
const arr = (v: unknown): Raw[] => (Array.isArray(v) ? v.filter(isRecord) : []);
const round2 = (n: number) => Math.round(n * 100) / 100;
const toCents = (n: number) => Math.round(n * 100);

const validIso = (v: unknown): string | null => {
  const s = str(v);
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
/** Data yyyy-mm-dd de verdade (rejeita 2026-02-30). */
export function isValidScheduledDate(value: string | null | undefined): value is string {
  if (!value || !DATE_ONLY.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

const STATUS_ALIASES: Record<string, OpsStatus> = {
  substitution_pending: "awaiting_substitution",
  separating: "picking",
  ready_for_pickup: "ready",
  canceled: "cancelled",
};

/** Qualquer status conhecido (operacional, legado ou apelido) → operacional. */
export function normalizeOrderStatus(raw: string | null | undefined): OpsStatus | null {
  if (!raw) return null;
  const key = raw.trim().toLowerCase();
  if (isOpsStatus(key)) return key;
  return STATUS_ALIASES[key] ?? legacyToOps(key);
}

function normalizeItem(raw: Raw, index: number): CustomerOrderItem | null {
  const productId = str(pick(raw, "productId", "product_id"));
  const id = str(raw["id"]);
  // Pedido local antigo: item só tinha id do produto, nome, preço e qty.
  const resolvedProductId = productId ?? id;
  if (!resolvedProductId) return null;
  const quantity = num(pick(raw, "quantity", "qty")) ?? 1;
  const unitPrice = num(pick(raw, "unitPrice", "unit_price", "price"));
  const subtotal =
    num(raw["subtotal"]) ?? (unitPrice !== null ? round2(unitPrice * quantity) : null);
  return {
    id: id ?? `${resolvedProductId}-${index}`,
    productId: resolvedProductId,
    variantId: str(pick(raw, "variantId", "variant_id")),
    name: str(pick(raw, "name", "productName", "product_name")) ?? "Produto",
    brand: str(pick(raw, "brand", "productBrand", "product_brand")),
    variantName: str(pick(raw, "variantName", "variant_name")),
    imageUrl: str(pick(raw, "imageUrl", "image_url")),
    quantity: quantity > 0 ? quantity : 1,
    unitPrice,
    subtotal,
    saleMode: str(pick(raw, "saleMode", "sale_mode")) === "weight" ? "weight" : "unit",
    estimatedGrams: posInt(pick(raw, "estimatedGrams", "estimated_grams")),
    actualGrams: posInt(pick(raw, "actualGrams", "actual_grams")),
    weightApprovalStatus: str(pick(raw, "weightApprovalStatus", "weight_approval_status")),
  };
}

function normalizeSubstitution(raw: Raw, preference: string | null): CustomerSubstitution | null {
  const id = str(raw["id"]);
  if (!id) return null;
  const original = isRecord(raw["original"]) ? raw["original"] : {};
  const substituteRaw = isRecord(raw["substitute"]) ? raw["substitute"] : null;
  const substituteProductId = str(
    substituteRaw ? pick(substituteRaw, "productId", "product_id", "id") : undefined,
    pick(raw, "substituteProductId", "substitute_product_id"),
  );
  const substituteName = str(
    substituteRaw?.["name"],
    pick(raw, "substituteName", "substitute_name"),
  );
  const status = (str(raw["status"]) ?? "pending").toLowerCase();
  const actionRaw = str(pick(raw, "action", "approvedAction", "approved_action"))?.toLowerCase();
  const action =
    actionRaw === "removal" || actionRaw === "remove"
      ? ("removal" as const)
      : actionRaw === "substitute" || actionRaw === "substitution"
        ? ("substitute" as const)
        : substituteProductId || substituteName
          ? ("substitute" as const)
          : null;
  const explicitDecision = pick(
    raw,
    "decisionRequired",
    "decision_required",
    "awaitingCustomer",
    "awaiting_customer",
  );
  const decisionRequired =
    typeof explicitDecision === "boolean"
      ? explicitDecision
      : status === "pending" && preference !== "replace_similar" && preference !== "remove_item";
  return {
    id,
    orderItemId: str(pick(raw, "orderItemId", "order_item_id", "itemId", "item_id")) ?? "",
    status,
    action,
    decisionRequired,
    original: {
      productId: str(
        original["productId"],
        original["product_id"],
        pick(raw, "originalProductId", "original_product_id"),
      ),
      name: str(original["name"], pick(raw, "originalName", "original_name")),
      quantity: num(original["quantity"], pick(raw, "originalQuantity", "original_quantity")),
      unitPrice: num(
        original["unitPrice"],
        original["unit_price"],
        pick(raw, "originalUnitPrice", "original_unit_price"),
      ),
    },
    substitute:
      substituteProductId || substituteName
        ? {
            productId: substituteProductId,
            variantId: str(
              substituteRaw ? pick(substituteRaw, "variantId", "variant_id") : undefined,
              pick(raw, "substituteVariantId", "substitute_variant_id"),
            ),
            name: substituteName,
            variantName: str(
              substituteRaw ? pick(substituteRaw, "variantName", "variant_name") : undefined,
              pick(raw, "substituteVariantName", "substitute_variant_name"),
            ),
            quantity: num(
              substituteRaw?.["quantity"],
              pick(raw, "substituteQuantity", "substitute_quantity"),
            ),
            unitPrice: num(
              substituteRaw ? pick(substituteRaw, "unitPrice", "unit_price", "price") : undefined,
              pick(
                raw,
                "substituteUnitPrice",
                "substitute_unit_price",
                "substitutePrice",
                "substitute_price",
              ),
            ),
          }
        : null,
    priceDifference: num(
      pick(raw, "priceDifference", "price_difference", "priceDiff", "price_diff"),
    ),
    requestedAt: validIso(pick(raw, "requestedAt", "requested_at", "createdAt", "created_at")),
    decidedAt: validIso(pick(raw, "decidedAt", "decided_at")),
  };
}

function normalizeEvent(raw: Raw): CustomerOrderEvent {
  const rawStatus = str(
    pick(
      raw,
      "toStatus",
      "to_status",
      "toOperationalStatus",
      "to_operational_status",
      "newStatus",
      "new_status",
      "status",
    ),
  );
  // Sem status de destino, só aceita tipo de evento que É um estado conhecido.
  const eventType = str(pick(raw, "eventType", "event_type", "type", "event"));
  const status = normalizeOrderStatus(rawStatus) ?? normalizeOrderStatus(eventType);
  return {
    id: str(raw["id"]),
    status,
    rawStatus: rawStatus ?? eventType,
    occurredAt: validIso(pick(raw, "occurredAt", "occurred_at", "createdAt", "created_at")),
    // note/actor_id do evento são internos: nunca copiados.
  };
}

function normalizeAdjustment(raw: Raw, index: number): OrderValueAdjustment | null {
  const amount = num(raw["amount"], raw["value"]);
  if (amount === null) return null;
  const kindRaw = str(raw["kind"], raw["type"])?.toLowerCase();
  const kind: OrderValueAdjustment["kind"] =
    kindRaw === "substitution" ||
    kindRaw === "weight" ||
    kindRaw === "discount" ||
    kindRaw === "delivery_fee" ||
    kindRaw === "refund"
      ? kindRaw
      : "other";
  const statusRaw = str(raw["status"])?.toLowerCase();
  return {
    id: str(raw["id"]) ?? `adjustment-${index}`,
    kind,
    label: str(raw["label"], raw["description"]),
    amount: round2(amount),
    status: statusRaw === "applied" ? "applied" : statusRaw === "rejected" ? "rejected" : "pending",
    createdAt: validIso(pick(raw, "createdAt", "created_at")),
  };
}

/**
 * Converte uma linha do servidor (snake_case), um objeto da UI (camelCase)
 * ou um pedido local antigo no tipo do cliente, descartando nota interna,
 * custo, responsável, prioridade e ator. Sem id nem número → null.
 */
export function normalizeCustomerOrder(raw: unknown): CustomerOrder | null {
  if (!isRecord(raw)) return null;
  const orderNumber = str(pick(raw, "orderNumber", "order_number"));
  const id = str(raw["id"]) ?? orderNumber;
  if (!id) return null;

  const operational = str(pick(raw, "operationalStatus", "operational_status"));
  const legacy = str(raw["status"]);
  const status = normalizeOrderStatus(operational) ?? normalizeOrderStatus(legacy);
  const preference = str(pick(raw, "substitutionPreference", "substitution_preference"));
  const items = arr(pick(raw, "items", "orderItems", "order_items"))
    .map(normalizeItem)
    .filter((i): i is CustomerOrderItem => i !== null);

  const scheduledDateRaw = str(
    pick(raw, "scheduledDate", "scheduled_date", "deliveryDate", "delivery_date"),
  );
  const scheduledDate = isValidScheduledDate(scheduledDateRaw) ? scheduledDateRaw : null;
  const deliveryAddress = str(pick(raw, "deliveryAddress", "delivery_address"));
  const fulfillmentRaw = str(
    pick(raw, "fulfillment", "fulfillmentType", "fulfillment_type"),
  )?.toLowerCase();
  // Pedido legado (antes da retirada existir) era sempre entrega agendada.
  const fulfillment: FulfillmentType | null =
    fulfillmentRaw === "pickup" || fulfillmentRaw === "delivery"
      ? fulfillmentRaw
      : scheduledDate || deliveryAddress
        ? "delivery"
        : null;

  const subtotal =
    num(raw["subtotal"]) ??
    (items.length && items.every((i) => i.subtotal !== null)
      ? round2(items.reduce((s, i) => s + (i.subtotal ?? 0), 0))
      : null);
  const deliveryFee = num(pick(raw, "deliveryFee", "delivery_fee"));
  const discount = num(raw["discount"]);
  const total =
    num(raw["total"]) ??
    (subtotal !== null ? round2(subtotal + (deliveryFee ?? 0) - (discount ?? 0)) : null);

  const reviewRaw = isRecord(raw["review"]) ? raw["review"] : null;
  const rating = reviewRaw
    ? num(reviewRaw["rating"])
    : num(pick(raw, "reviewRating", "review_rating"));

  return {
    id,
    orderNumber,
    storeName: str(pick(raw, "storeName", "store_name")),
    createdAt: validIso(pick(raw, "createdAt", "created_at")),
    updatedAt: validIso(pick(raw, "updatedAt", "updated_at")),
    status,
    rawStatus: operational ?? legacy,
    fulfillment,
    scheduledDate,
    scheduledSlot: str(
      pick(
        raw,
        "scheduledSlot",
        "scheduled_slot",
        "deliverySlot",
        "delivery_slot",
        "slotLabel",
        "slot_label",
      ),
    ),
    deliveryAddress,
    deliveryInstructions: str(pick(raw, "deliveryInstructions", "delivery_instructions")),
    customerNote: str(pick(raw, "customerNote", "customer_note", "notes")),
    substitutionPreference: preference,
    paymentMethod: str(pick(raw, "paymentMethod", "payment_method")),
    paymentStatus: str(pick(raw, "paymentStatus", "payment_status")),
    items,
    substitutions: arr(pick(raw, "substitutions", "orderSubstitutions", "order_substitutions"))
      .map((s) => normalizeSubstitution(s, preference))
      .filter((s): s is CustomerSubstitution => s !== null),
    events: arr(pick(raw, "events", "orderEvents", "order_events")).map(normalizeEvent),
    adjustments: arr(pick(raw, "adjustments", "valueAdjustments", "value_adjustments"))
      .map(normalizeAdjustment)
      .filter((a): a is OrderValueAdjustment => a !== null),
    subtotal,
    deliveryFee,
    discount,
    total,
    deliveredAt: validIso(pick(raw, "deliveredAt", "delivered_at")),
    cancelledAt: validIso(pick(raw, "cancelledAt", "cancelled_at", "canceledAt", "canceled_at")),
    review:
      rating !== null && rating >= 1 && rating <= 5
        ? {
            rating,
            comment: reviewRaw ? str(reviewRaw["comment"]) : null,
            createdAt: reviewRaw ? validIso(pick(reviewRaw, "createdAt", "created_at")) : null,
          }
        : null,
  };
}

export function normalizeCustomerOrders(raw: unknown): CustomerOrder[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(normalizeCustomerOrder).filter((o): o is CustomerOrder => o !== null);
}

// ---------------------------------------------------------------------------
// Número do pedido, situação e rótulos
// ---------------------------------------------------------------------------

/** Forma comparável do número: sem "#"/espaços, caixa alta ("mm-1001" → "MM-1001"). */
export function normalizeOrderNumber(value: string | null | undefined): string {
  return (value ?? "").replace(/[\s#]/g, "").toUpperCase();
}

/**
 * Número para exibição: "#MM-1001". Número puro vira "#1001" (não inventa
 * prefixo de outra loja); sem número, usa os 8 primeiros caracteres do id
 * (mesmo fallback do painel); sem nada, "—".
 */
export function formatOrderNumber(
  orderNumber: string | number | null | undefined,
  fallbackId?: string | null | undefined,
): string {
  const normalized = normalizeOrderNumber(
    orderNumber === null || orderNumber === undefined ? null : String(orderNumber),
  );
  if (normalized) return `#${normalized}`;
  const fallback = normalizeOrderNumber(fallbackId).slice(0, 8);
  return fallback ? `#${fallback}` : "—";
}

export type OrderSituation = "in_progress" | "history" | "unknown";

const TERMINAL: ReadonlySet<OpsStatus> = new Set(["delivered", "cancelled"]);

/** Em andamento × histórico (entregue/cancelado). Desconhecido não é chutado. */
export function orderSituation(order: Pick<CustomerOrder, "status">): OrderSituation {
  if (!order.status) return "unknown";
  return TERMINAL.has(order.status) ? "history" : "in_progress";
}

export const isOrderInProgress = (order: Pick<CustomerOrder, "status">): boolean =>
  orderSituation(order) === "in_progress";
export const isOrderHistory = (order: Pick<CustomerOrder, "status">): boolean =>
  orderSituation(order) === "history";

const CUSTOMER_STATUS_LABELS: Record<OpsStatus, string> = {
  received: "Pedido recebido",
  awaiting_payment: "Aguardando pagamento",
  confirmed: "Pedido confirmado",
  picking: "Em separação",
  awaiting_substitution: "Aguardando substituição",
  checked: "Pedido conferido",
  packed: "Pedido embalado",
  ready: "Pronto",
  out_for_delivery: "Saiu para entrega",
  delivered: "Entregue",
  cancelled: "Cancelado",
};

/**
 * Rótulo do estado para o cliente. "Pronto" ganha o destino real
 * (retirada/entrega) e substituição pendente de decisão do cliente diz
 * isso. Estado desconhecido volta o texto cru, nunca um chute.
 */
export function customerStatusLabel(
  order: Pick<CustomerOrder, "status" | "rawStatus" | "fulfillment" | "substitutions">,
): string {
  if (!order.status) return order.rawStatus?.trim() ? order.rawStatus : "Situação não informada";
  if (order.status === "ready") {
    if (order.fulfillment === "pickup") return "Pronto para retirada";
    if (order.fulfillment === "delivery") return "Pronto para entrega";
  }
  if (
    order.status === "awaiting_substitution" &&
    order.substitutions.some((s) => s.status === "pending" && s.decisionRequired)
  ) {
    return "Aguardando sua decisão sobre uma substituição";
  }
  return CUSTOMER_STATUS_LABELS[order.status];
}

// ---------------------------------------------------------------------------
// Filtros: período, situação e andamento × histórico
// ---------------------------------------------------------------------------

export type MyOrdersScope = "all" | "in_progress" | "history";
export type MyOrdersPeriod =
  "all" | "last_7_days" | "last_30_days" | "last_90_days" | "last_6_months" | "last_12_months";

export type MyOrdersFilter = {
  scope?: MyOrdersScope | undefined;
  statuses?: readonly OpsStatus[] | undefined;
  period?: MyOrdersPeriod | undefined;
  /** Início customizado (ISO ou yyyy-mm-dd, inclusivo); vence `period`. */
  from?: string | undefined;
  /** Fim customizado (ISO ou yyyy-mm-dd, inclusivo); vence `period`. */
  to?: string | undefined;
  /** Busca por número do pedido ou nome de item, sem caixa/acento. */
  search?: string | undefined;
};

const normalizeText = (v: string) => v.normalize("NFD").replace(/\p{M}/gu, "").trim().toLowerCase();

function periodCutoff(period: MyOrdersPeriod, nowMs: number): number | null {
  const day = 86_400_000;
  switch (period) {
    case "last_7_days":
      return nowMs - 7 * day;
    case "last_30_days":
      return nowMs - 30 * day;
    case "last_90_days":
      return nowMs - 90 * day;
    case "last_6_months":
    case "last_12_months": {
      const d = new Date(nowMs);
      d.setMonth(d.getMonth() - (period === "last_6_months" ? 6 : 12));
      return d.getTime();
    }
    default:
      return null;
  }
}

/** Limite yyyy-mm-dd compara o dia UTC (mesma regra do filtro operacional). */
function matchesBound(createdMs: number, bound: string, kind: "from" | "to"): boolean {
  if (DATE_ONLY.test(bound)) {
    const day = new Date(createdMs).toISOString().slice(0, 10);
    return kind === "from" ? day >= bound : day <= bound;
  }
  const boundMs = Date.parse(bound);
  if (Number.isNaN(boundMs)) return true; // limite inválido não filtra
  return kind === "from" ? createdMs >= boundMs : createdMs <= boundMs;
}

/**
 * Filtra os pedidos do cliente (filtros combinam com E, ordem preservada,
 * entrada não mutada). Pedido sem data válida sai de qualquer filtro de
 * período; estado desconhecido só aparece em scope "all" sem `statuses`.
 */
export function filterMyOrders(
  orders: readonly CustomerOrder[],
  filter: MyOrdersFilter = {},
  now: Date | string | number = new Date(),
): CustomerOrder[] {
  const scope = filter.scope ?? "all";
  const statuses = filter.statuses?.length ? new Set(filter.statuses) : null;
  const search = filter.search ? normalizeText(filter.search) : "";
  const searchNumber = normalizeOrderNumber(filter.search);
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const cutoff =
    !filter.from && !filter.to && filter.period && Number.isFinite(nowMs)
      ? periodCutoff(filter.period, nowMs)
      : null;
  const hasDateFilter = cutoff !== null || Boolean(filter.from || filter.to);

  return orders.filter((order) => {
    if (scope !== "all" && orderSituation(order) !== scope) return false;
    if (statuses && (!order.status || !statuses.has(order.status))) return false;
    if (search) {
      const byNumber =
        searchNumber !== "" &&
        normalizeOrderNumber(order.orderNumber ?? order.id).includes(searchNumber);
      const byItem = order.items.some((i) => normalizeText(i.name).includes(search));
      if (!byNumber && !byItem) return false;
    }
    if (hasDateFilter) {
      const createdMs = order.createdAt ? Date.parse(order.createdAt) : Number.NaN;
      if (Number.isNaN(createdMs)) return false;
      if (cutoff !== null && createdMs < cutoff) return false;
      if (filter.from && !matchesBound(createdMs, filter.from, "from")) return false;
      if (filter.to && !matchesBound(createdMs, filter.to, "to")) return false;
    }
    return true;
  });
}

/** Mais recentes primeiro; sem data vai para o fim; desempate determinístico. */
export function sortMyOrders(orders: readonly CustomerOrder[]): CustomerOrder[] {
  const time = (o: CustomerOrder) => {
    const t = o.createdAt ? Date.parse(o.createdAt) : Number.NaN;
    return Number.isNaN(t) ? Number.NEGATIVE_INFINITY : t;
  };
  return [...orders].sort(
    (a, b) =>
      time(b) - time(a) ||
      normalizeOrderNumber(a.orderNumber ?? a.id).localeCompare(
        normalizeOrderNumber(b.orderNumber ?? b.id),
      ) ||
      a.id.localeCompare(b.id),
  );
}

export type MyOrdersCounts = { all: number; inProgress: number; history: number; unknown: number };

export function countMyOrders(orders: readonly CustomerOrder[]): MyOrdersCounts {
  const counts: MyOrdersCounts = { all: orders.length, inProgress: 0, history: 0, unknown: 0 };
  for (const order of orders) {
    const situation = orderSituation(order);
    if (situation === "in_progress") counts.inProgress += 1;
    else if (situation === "history") counts.history += 1;
    else counts.unknown += 1;
  }
  return counts;
}

// ---------------------------------------------------------------------------
// Timeline e agendamento (só o que foi registrado)
// ---------------------------------------------------------------------------

export type OrderTimelineStep = {
  status: OpsStatus;
  label: string;
  /** Horário registrado; null = estado real, horário não registrado. */
  occurredAt: string | null;
  state: "completed" | "current" | "cancelled";
};

export type ScheduledWindow = {
  date: string;
  slot: string;
  /** "29/12/2026 · 14h às 16h" — montado da data/faixa registradas. */
  label: string;
};

export type OrderTimeline = {
  steps: OrderTimelineStep[];
  /**
   * Janela agendada real (data + faixa registradas e pedido em andamento).
   * Null quando não há agendamento completo ou o pedido já terminou —
   * previsão nunca é estimada a partir de média/relógio/localização.
   */
  scheduled: ScheduledWindow | null;
};

export function scheduledWindow(
  order: Pick<CustomerOrder, "status" | "scheduledDate" | "scheduledSlot">,
): ScheduledWindow | null {
  if (!order.status || TERMINAL.has(order.status)) return null;
  if (!isValidScheduledDate(order.scheduledDate) || !order.scheduledSlot?.trim()) return null;
  const [y, m, d] = order.scheduledDate.split("-");
  return {
    date: order.scheduledDate,
    slot: order.scheduledSlot.trim(),
    label: `${d}/${m}/${y} · ${order.scheduledSlot.trim()}`,
  };
}

/**
 * Timeline a partir dos eventos registrados + estado atual. Não inventa
 * etapas futuras, horários nem localização: estado sem evento entra com
 * `occurredAt: null`; a criação só vira "recebido" quando o estado do
 * pedido é conhecido (pedido local antigo sem estado não ganha timeline).
 */
export function buildOrderTimeline(order: CustomerOrder): OrderTimeline {
  const rawSteps: { status: OpsStatus; occurredAt: string | null }[] = [];
  for (const event of order.events) {
    if (!event.status) continue;
    const prev = rawSteps[rawSteps.length - 1];
    if (prev && prev.status === event.status) {
      // Repetição consecutiva: fica o horário registrado mais antigo.
      if (!prev.occurredAt && event.occurredAt) prev.occurredAt = event.occurredAt;
      else if (prev.occurredAt && event.occurredAt && event.occurredAt < prev.occurredAt) {
        prev.occurredAt = event.occurredAt;
      }
      continue;
    }
    rawSteps.push({ status: event.status, occurredAt: event.occurredAt });
  }

  // Eventos todos com horário fora de ordem: ordena pelo registro.
  // Com algum sem horário, a ordem de chegada é a única sequência honesta.
  if (rawSteps.length > 1 && rawSteps.every((s) => s.occurredAt)) {
    rawSteps.sort((a, b) => (a.occurredAt as string).localeCompare(b.occurredAt as string));
  }

  if (order.status && order.createdAt && !rawSteps.some((s) => s.status === "received")) {
    const firstTimed = rawSteps.find((s) => s.occurredAt)?.occurredAt;
    if (!firstTimed || order.createdAt <= firstTimed) {
      rawSteps.unshift({ status: "received", occurredAt: order.createdAt });
    }
  }

  if (order.status) {
    const last = rawSteps[rawSteps.length - 1];
    const terminalAt =
      order.status === "delivered"
        ? order.deliveredAt
        : order.status === "cancelled"
          ? order.cancelledAt
          : null;
    if (!last || last.status !== order.status) {
      rawSteps.push({ status: order.status, occurredAt: terminalAt });
    } else if (!last.occurredAt && terminalAt) {
      last.occurredAt = terminalAt;
    }
  }

  const steps: OrderTimelineStep[] = rawSteps.map((step, index) => ({
    status: step.status,
    label: customerStatusLabel({ ...order, status: step.status, rawStatus: step.status }),
    occurredAt: step.occurredAt,
    state:
      step.status === "cancelled"
        ? "cancelled"
        : index === rawSteps.length - 1 && order.status !== "delivered"
          ? "current"
          : "completed",
  }));

  return { steps, scheduled: scheduledWindow(order) };
}

// ---------------------------------------------------------------------------
// Cancelamento, avaliação e substituição pendente
// ---------------------------------------------------------------------------

export type CancelEligibility = {
  allowed: boolean;
  reason:
    | "allowed"
    | "unknown_status"
    | "already_cancelled"
    | "delivered"
    | "out_for_delivery"
    | "preparation_started";
  /** Separação já começou: cancelar só falando com a loja. */
  requiresStoreContact: boolean;
  message: string;
};

const SELF_CANCEL_STATUSES: ReadonlySet<OpsStatus> = new Set([
  "received",
  "awaiting_payment",
  "confirmed",
]);

/**
 * O cliente cancela sozinho até a confirmação; depois que a separação
 * começa (picking em diante) só pela loja, e saiu/entregue/cancelado
 * nunca. O servidor revalida na máquina de estados da Fase 25.
 */
export function cancelEligibility(order: Pick<CustomerOrder, "status">): CancelEligibility {
  switch (order.status) {
    case null:
      return {
        allowed: false,
        reason: "unknown_status",
        requiresStoreContact: true,
        message: "Não foi possível confirmar a situação do pedido. Fale com a loja para cancelar.",
      };
    case "cancelled":
      return {
        allowed: false,
        reason: "already_cancelled",
        requiresStoreContact: false,
        message: "Este pedido já está cancelado.",
      };
    case "delivered":
      return {
        allowed: false,
        reason: "delivered",
        requiresStoreContact: false,
        message: "Pedido entregue não pode ser cancelado.",
      };
    case "out_for_delivery":
      return {
        allowed: false,
        reason: "out_for_delivery",
        requiresStoreContact: true,
        message: "O pedido já saiu para entrega. Fale com a loja.",
      };
    default:
      if (SELF_CANCEL_STATUSES.has(order.status)) {
        return {
          allowed: true,
          reason: "allowed",
          requiresStoreContact: false,
          message: "Você pode cancelar este pedido.",
        };
      }
      return {
        allowed: false,
        reason: "preparation_started",
        requiresStoreContact: true,
        message: "A separação já começou. Fale com a loja para cancelar.",
      };
  }
}

export const canCustomerCancel = (order: Pick<CustomerOrder, "status">): boolean =>
  cancelEligibility(order).allowed;

/** Avaliar só depois da entrega e uma vez (editar é outra regra). */
export function canReviewOrder(order: Pick<CustomerOrder, "status" | "review">): boolean {
  return order.status === "delivered" && order.review === null;
}

export type ReviewValidation =
  | { ok: true; rating: number; comment: string | null }
  | {
      ok: false;
      reason: "not_delivered" | "already_reviewed" | "invalid_rating" | "comment_too_long";
      message: string;
    };

export const MAX_REVIEW_COMMENT_LENGTH = 500;

export function validateOrderReview(
  order: Pick<CustomerOrder, "status" | "review">,
  input: { rating: number; comment?: string | null | undefined },
): ReviewValidation {
  if (order.status !== "delivered") {
    return {
      ok: false,
      reason: "not_delivered",
      message: "Avalie depois que o pedido for entregue.",
    };
  }
  if (order.review !== null) {
    return { ok: false, reason: "already_reviewed", message: "Este pedido já foi avaliado." };
  }
  if (!Number.isInteger(input.rating) || input.rating < 1 || input.rating > 5) {
    return { ok: false, reason: "invalid_rating", message: "Escolha de 1 a 5 estrelas." };
  }
  const comment = input.comment?.trim() ? input.comment.trim() : null;
  if (comment && comment.length > MAX_REVIEW_COMMENT_LENGTH) {
    return {
      ok: false,
      reason: "comment_too_long",
      message: `O comentário pode ter até ${MAX_REVIEW_COMMENT_LENGTH} caracteres.`,
    };
  }
  return { ok: true, rating: input.rating, comment };
}

/** Diferença de preço da substituição, só com preços reais dos dois lados. */
export function substitutionPriceDifference(sub: CustomerSubstitution): number | null {
  if (sub.priceDifference !== null) return round2(sub.priceDifference);
  if (sub.action === "removal") {
    return sub.original.unitPrice !== null
      ? round2(-sub.original.unitPrice * (sub.original.quantity ?? 1))
      : null;
  }
  if (!sub.substitute || sub.original.unitPrice === null || sub.substitute.unitPrice === null) {
    return null;
  }
  const originalTotal = sub.original.unitPrice * (sub.original.quantity ?? 1);
  const substituteTotal =
    sub.substitute.unitPrice * (sub.substitute.quantity ?? sub.original.quantity ?? 1);
  return round2(substituteTotal - originalTotal);
}

export function pendingSubstitutions(
  order: Pick<CustomerOrder, "substitutions">,
): CustomerSubstitution[] {
  return order.substitutions.filter((s) => s.status === "pending" && s.decisionRequired);
}

export type SubstitutionDecision = "approved" | "rejected";

export type SubstitutionDecisionValidation =
  | { ok: true; substitution: CustomerSubstitution; priceDifference: number | null }
  | {
      ok: false;
      reason:
        | "not_found"
        | "not_pending"
        | "decision_not_required"
        | "order_finished"
        | "missing_substitute"
        | "price_difference_unknown"
        | "price_difference_not_acknowledged";
      message: string;
    };

/**
 * Aprovar/recusar substituição pendente. Aprovar troca mais cara exige
 * ciência explícita da diferença; aprovar sem saber a diferença não passa
 * (a UI precisa mostrar o valor antes) — recusar nunca exige isso.
 */
export function validateSubstitutionDecision(
  order: Pick<CustomerOrder, "status" | "substitutions">,
  substitutionId: string,
  decision: SubstitutionDecision,
  opts: { acknowledgedPriceDifference?: boolean | undefined } = {},
): SubstitutionDecisionValidation {
  const substitution = order.substitutions.find((s) => s.id === substitutionId);
  if (!substitution) {
    return { ok: false, reason: "not_found", message: "Substituição não encontrada neste pedido." };
  }
  if (!order.status || TERMINAL.has(order.status) || order.status === "out_for_delivery") {
    return {
      ok: false,
      reason: "order_finished",
      message: "Este pedido não aceita mais decisões de substituição.",
    };
  }
  if (substitution.status !== "pending") {
    return { ok: false, reason: "not_pending", message: "Esta substituição já foi decidida." };
  }
  if (!substitution.decisionRequired) {
    return {
      ok: false,
      reason: "decision_not_required",
      message: "Esta substituição segue a preferência registrada e não aguarda sua decisão.",
    };
  }
  const priceDifference = substitutionPriceDifference(substitution);
  if (decision === "approved") {
    if (substitution.action !== "removal" && !substitution.substitute) {
      return {
        ok: false,
        reason: "missing_substitute",
        message: "Nenhum item substituto foi proposto.",
      };
    }
    if (priceDifference === null) {
      return {
        ok: false,
        reason: "price_difference_unknown",
        message: "A diferença de preço ainda não foi informada. Aguarde a loja confirmar o valor.",
      };
    }
    if (priceDifference > 0 && !opts.acknowledgedPriceDifference) {
      return {
        ok: false,
        reason: "price_difference_not_acknowledged",
        message: "Confirme que você aceita a diferença de preço da substituição.",
      };
    }
  }
  return { ok: true, substitution, priceDifference };
}

export const canDecideSubstitution = (
  order: Pick<CustomerOrder, "status" | "substitutions">,
  substitutionId: string,
): boolean => validateSubstitutionDecision(order, substitutionId, "rejected").ok;

// ---------------------------------------------------------------------------
// Alterações de valor
// ---------------------------------------------------------------------------

export type OrderValueChange = {
  id: string;
  kind: "substitution" | "weight" | "adjustment";
  label: string;
  /** Diferença com sinal; null = valor ainda desconhecido. */
  amount: number | null;
  status: "pending" | "applied" | "rejected";
  /** Já está dentro de `order.total`; null = não dá para afirmar. */
  includedInTotal: boolean | null;
  referenceId: string;
};

/**
 * O que mudou (ou pode mudar) no valor: substituição pendente/aprovada,
 * peso real diferente do estimado e ajustes registrados. Pendente nunca é
 * apresentado como cobrado; total não muda silenciosamente (Fase 25).
 */
export function orderValueChanges(order: CustomerOrder): OrderValueChange[] {
  const changes: OrderValueChange[] = [];

  for (const sub of order.substitutions) {
    if (sub.status !== "pending" && sub.status !== "approved" && sub.status !== "rejected")
      continue;
    const originalName = sub.original.name ?? "item";
    changes.push({
      id: `substitution-${sub.id}`,
      kind: "substitution",
      label:
        sub.action === "removal"
          ? `Remoção de ${originalName}`
          : `Substituição de ${originalName}${sub.substitute?.name ? ` por ${sub.substitute.name}` : ""}`,
      amount: substitutionPriceDifference(sub),
      status:
        sub.status === "pending" ? "pending" : sub.status === "approved" ? "applied" : "rejected",
      // Aprovar não prova que o total já foi recalculado (acerto é financeiro).
      includedInTotal: sub.status === "rejected" ? false : null,
      referenceId: sub.id,
    });
  }

  for (const item of order.items) {
    if (
      item.saleMode !== "weight" ||
      item.estimatedGrams === null ||
      item.actualGrams === null ||
      item.actualGrams === item.estimatedGrams ||
      item.unitPrice === null ||
      item.subtotal === null
    ) {
      continue;
    }
    const estimatedTotal = round2(item.unitPrice * item.quantity);
    const approval = item.weightApprovalStatus?.toLowerCase();
    changes.push({
      id: `weight-${item.id}`,
      kind: "weight",
      label: `Peso real de ${item.name} (${item.actualGrams} g em vez de ${item.estimatedGrams} g por pacote)`,
      amount: round2(item.subtotal - estimatedTotal),
      status: approval === "rejected" ? "rejected" : approval === "pending" ? "pending" : "applied",
      // Peso aprovado recalcula subtotal/total no banco (Fase 17).
      includedInTotal: approval === "pending" || approval === "rejected" ? false : true,
      referenceId: item.id,
    });
  }

  for (const adjustment of order.adjustments) {
    changes.push({
      id: `adjustment-${adjustment.id}`,
      kind: "adjustment",
      label: adjustment.label ?? "Ajuste de valor",
      amount: adjustment.amount,
      status: adjustment.status,
      includedInTotal: adjustment.status === "applied",
      referenceId: adjustment.id,
    });
  }

  return changes;
}

export type OrderValueSummary = {
  subtotal: number | null;
  deliveryFee: number | null;
  discount: number | null;
  total: number | null;
  /** Soma das alterações pendentes com valor conhecido (ainda não cobradas). */
  pendingChangesTotal: number;
  /** Há alteração pendente com valor desconhecido: total pode mudar. */
  hasUnknownPendingChange: boolean;
  changes: OrderValueChange[];
};

export function summarizeOrderValues(order: CustomerOrder): OrderValueSummary {
  const changes = orderValueChanges(order);
  const pending = changes.filter((c) => c.status === "pending");
  return {
    subtotal: order.subtotal,
    deliveryFee: order.deliveryFee,
    discount: order.discount,
    total: order.total,
    pendingChangesTotal: round2(
      pending.reduce((s, c) => s + (c.amount !== null ? toCents(c.amount) : 0), 0) / 100,
    ),
    hasUnknownPendingChange: pending.some((c) => c.amount === null),
    changes,
  };
}

// ---------------------------------------------------------------------------
// Recompra contra o catálogo atual
// ---------------------------------------------------------------------------

export type RepurchaseUnavailableReason =
  | "not_found"
  | "inactive"
  | "out_of_stock"
  | "variant_not_found"
  | "variant_unavailable"
  | "sale_mode_changed"
  | "missing_weight"
  | "invalid_price";

export type RepurchaseLine = {
  sourceItem: CustomerOrderItem;
  available: boolean;
  unavailableReason: RepurchaseUnavailableReason | null;
  /** Quantidade pedida no pedido original (unidades ou pacotes). */
  requestedQuantity: number;
  /** Quantidade que entra no carrinho (unidades ou incrementos de peso). */
  includedQuantity: number;
  /** Estoque conhecido limitou a quantidade/peso incluído. */
  quantityAdjusted: boolean;
  requestedGrams: number | null;
  includedGrams: number | null;
  /** Preço atual: por unidade, ou por kg no modo peso. */
  currentPrice: number | null;
  priceBasis: "unit" | "kg";
  originalLineTotal: number | null;
  currentLineTotal: number | null;
  /** currentLineTotal − originalLineTotal (só linhas disponíveis comparáveis). */
  priceDifference: number | null;
  priceChange: "up" | "down" | "same" | "unknown";
  /** Variação pedida, mas o catálogo atual não expõe variações p/ conferir. */
  variantUnverified: boolean;
  cartLine: CartLine | null;
};

export type RepurchaseResult = {
  lines: RepurchaseLine[];
  /** Linhas prontas para o carrinho (indisponíveis fora, duplicadas somadas). */
  cartLines: CartLine[];
  availableCount: number;
  unavailableCount: number;
  /** Subtotal atual só do que entra no carrinho. */
  currentSubtotal: number;
  /** Subtotal original das mesmas linhas disponíveis (comparável). */
  originalComparableSubtotal: number | null;
  priceDifference: number | null;
  hasPriceChanges: boolean;
  canRepurchase: boolean;
};

function repurchaseLine(item: CustomerOrderItem, product: Product | undefined): RepurchaseLine {
  const base: RepurchaseLine = {
    sourceItem: item,
    available: false,
    unavailableReason: null,
    requestedQuantity: item.quantity,
    includedQuantity: 0,
    quantityAdjusted: false,
    requestedGrams:
      item.saleMode === "weight"
        ? (item.actualGrams ?? item.estimatedGrams) !== null
          ? (item.actualGrams ?? item.estimatedGrams ?? 0) * item.quantity
          : null
        : null,
    includedGrams: null,
    currentPrice: null,
    priceBasis: item.saleMode === "weight" ? "kg" : "unit",
    originalLineTotal: item.subtotal,
    currentLineTotal: null,
    priceDifference: null,
    priceChange: "unknown",
    variantUnverified: false,
    cartLine: null,
  };
  const unavailable = (reason: RepurchaseUnavailableReason): RepurchaseLine => ({
    ...base,
    unavailableReason: reason,
  });

  if (!product) return unavailable("not_found");
  if (product.status === "inactive" || product.status === "archived")
    return unavailable("inactive");
  if (product.stock === 0) return unavailable("out_of_stock");

  const variants = getVariants(product);
  const variant = findVariant(product, item.variantId);
  if (item.variantId && variants.length > 0 && !variant) return unavailable("variant_not_found");
  if (variant && !isVariantAvailable(variant)) return unavailable("variant_unavailable");
  const variantUnverified = Boolean(item.variantId && variants.length === 0);

  const currentMode = getSaleMode(product);
  // Unidade ↔ peso muda o significado da quantidade: não converte no escuro.
  if (currentMode !== item.saleMode) return unavailable("sale_mode_changed");

  const currentPrice = effectiveUnitPrice(product, {
    variantId: item.variantId ?? undefined,
    saleMode: currentMode,
  });
  if (!Number.isFinite(currentPrice) || currentPrice <= 0) return unavailable("invalid_price");

  let includedQuantity: number;
  let includedGrams: number | null = null;
  let quantityAdjusted = false;
  let currentLineTotal: number;

  if (currentMode === "weight") {
    if (base.requestedGrams === null || base.requestedGrams <= 0)
      return unavailable("missing_weight");
    const cfg = getWeightConfig(product, variant);
    let increments = Math.max(minWeightQty(cfg), Math.round(base.requestedGrams / cfg.stepGrams));
    const max = maxWeightQty(cfg);
    if (max !== null && increments > max) increments = max;
    includedQuantity = increments;
    includedGrams = increments * cfg.stepGrams;
    quantityAdjusted = includedGrams !== base.requestedGrams;
    currentLineTotal = round2((currentPrice * includedGrams) / 1000);
  } else {
    const stock = variant?.stock ?? product.stock;
    includedQuantity = Math.max(1, Math.floor(item.quantity));
    if (stock !== null && stock !== undefined && includedQuantity > stock) {
      includedQuantity = Math.floor(stock);
      quantityAdjusted = true;
    }
    if (includedQuantity < 1) return unavailable("out_of_stock");
    currentLineTotal = round2(currentPrice * includedQuantity);
  }

  // Comparação honesta: mesmo conteúdo. Com corte de estoque, compara o
  // preço unitário; no peso, o total para as gramas incluídas × original
  // proporcional às mesmas gramas.
  let comparableOriginal: number | null = null;
  if (item.subtotal !== null) {
    if (currentMode === "weight" && base.requestedGrams && includedGrams !== null) {
      comparableOriginal = round2((item.subtotal * includedGrams) / base.requestedGrams);
    } else if (!quantityAdjusted) {
      comparableOriginal = item.subtotal;
    } else if (item.unitPrice !== null) {
      comparableOriginal = round2(item.unitPrice * includedQuantity);
    }
  }
  const priceDifference =
    comparableOriginal !== null ? round2(currentLineTotal - comparableOriginal) : null;

  return {
    ...base,
    available: true,
    includedQuantity,
    quantityAdjusted,
    includedGrams,
    currentPrice,
    currentLineTotal,
    priceDifference,
    priceChange:
      priceDifference === null
        ? "unknown"
        : priceDifference > 0
          ? "up"
          : priceDifference < 0
            ? "down"
            : "same",
    variantUnverified,
    cartLine: {
      id: product.id,
      qty: includedQuantity,
      seenPrice: currentPrice,
      ...(item.variantId ? { variantId: item.variantId } : {}),
      ...(currentMode === "weight"
        ? { saleMode: "weight" as const, estimatedGrams: includedGrams ?? undefined }
        : {}),
    },
  };
}

/**
 * Recompra: confronta cada item com o catálogo ATUAL. Indisponível fica
 * fora do carrinho (nunca troca por outra variação/produto sozinho),
 * preço é o vigente e peso volta pelas gramas reais/estimadas registradas,
 * ajustadas ao incremento atual. Estoque desconhecido (null) não bloqueia.
 */
export function buildRepurchase(
  order: Pick<CustomerOrder, "items">,
  catalog: readonly Product[],
): RepurchaseResult {
  const byId = new Map(catalog.map((p) => [p.id, p]));
  const lines = order.items.map((item) => repurchaseLine(item, byId.get(item.productId)));
  const available = lines.filter((l) => l.available);

  const merged = new Map<string, CartLine>();
  for (const line of available) {
    if (!line.cartLine) continue;
    const key = `${line.cartLine.id}::${line.cartLine.variantId ?? ""}::${line.cartLine.saleMode ?? "unit"}`;
    const current = merged.get(key);
    if (!current) {
      merged.set(key, { ...line.cartLine });
    } else {
      current.qty += line.cartLine.qty;
      if (line.cartLine.estimatedGrams !== undefined) {
        current.estimatedGrams = (current.estimatedGrams ?? 0) + line.cartLine.estimatedGrams;
      }
    }
  }

  const currentSubtotal = round2(
    available.reduce((s, l) => s + toCents(l.currentLineTotal ?? 0), 0) / 100,
  );
  const comparable = available.filter((l) => l.priceDifference !== null);
  const originalComparableSubtotal =
    comparable.length === available.length && available.length > 0
      ? round2(
          comparable.reduce(
            (s, l) => s + toCents((l.currentLineTotal ?? 0) - (l.priceDifference ?? 0)),
            0,
          ) / 100,
        )
      : null;

  return {
    lines,
    cartLines: [...merged.values()],
    availableCount: available.length,
    unavailableCount: lines.length - available.length,
    currentSubtotal,
    originalComparableSubtotal,
    priceDifference:
      originalComparableSubtotal !== null
        ? round2(currentSubtotal - originalComparableSubtotal)
        : null,
    hasPriceChanges: available.some((l) => l.priceChange === "up" || l.priceChange === "down"),
    canRepurchase: available.length > 0,
  };
}

// ---------------------------------------------------------------------------
// Ações disponíveis (resumo para a UI)
// ---------------------------------------------------------------------------

export type CustomerOrderActions = {
  canCancel: boolean;
  cancelRequiresStoreContact: boolean;
  canReview: boolean;
  canRepurchase: boolean;
  pendingSubstitutionIds: string[];
};

export function customerOrderActions(order: CustomerOrder): CustomerOrderActions {
  const cancel = cancelEligibility(order);
  return {
    canCancel: cancel.allowed,
    cancelRequiresStoreContact: cancel.requiresStoreContact,
    canReview: canReviewOrder(order),
    canRepurchase: order.items.length > 0,
    pendingSubstitutionIds: pendingSubstitutions(order).map((s) => s.id),
  };
}
