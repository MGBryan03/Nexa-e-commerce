/**
 * Núcleo puro de operações de pedidos (Fase 25) — sem React, sem rede,
 * sem imports externos. Concentra as regras da tela operacional:
 * status/fluxo, filtros/fila, separação (picking), substituição,
 * concorrência otimista e preferências de alerta.
 *
 * O banco ainda usa os status legados; `legacyToOps`/`opsToLegacy`
 * fazem a ponte sem perder informação no sentido operacional → legado
 * (vários status operacionais colapsam num legado só, de propósito).
 */

// ---------------------------------------------------------------------------
// Status operacionais
// ---------------------------------------------------------------------------

export type OpsStatus =
  | "received"
  | "awaiting_payment"
  | "confirmed"
  | "picking"
  | "awaiting_substitution"
  | "checked"
  | "packed"
  | "ready"
  | "out_for_delivery"
  | "delivered"
  | "cancelled";

export const OPS_STATUSES: readonly OpsStatus[] = [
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
];

export const OPS_STATUS_LABELS: Record<OpsStatus, string> = {
  received: "Recebido",
  awaiting_payment: "Aguardando pagamento",
  confirmed: "Confirmado",
  picking: "Em separação",
  awaiting_substitution: "Aguardando substituição",
  checked: "Conferido",
  packed: "Embalado",
  ready: "Pronto",
  out_for_delivery: "Saiu para entrega",
  delivered: "Entregue",
  cancelled: "Cancelado",
};

/** Alias curto de `OPS_STATUS_LABELS` (mesma referência). */
export const OPS_LABEL = OPS_STATUS_LABELS;

export function isOpsStatus(value: unknown): value is OpsStatus {
  return typeof value === "string" && (OPS_STATUSES as readonly string[]).includes(value);
}

/** Rótulo PT do status; valor desconhecido volta como veio (nunca quebra a UI). */
export function opsStatusLabel(status: string): string {
  return isOpsStatus(status) ? OPS_STATUS_LABELS[status] : status;
}

// ---------------------------------------------------------------------------
// Ponte com os status legados do banco
// ---------------------------------------------------------------------------

export type LegacyStatus =
  | "pending_confirmation"
  | "confirmed"
  | "preparing"
  | "ready_for_delivery"
  | "out_for_delivery"
  | "delivered"
  | "cancelled";

const LEGACY_TO_OPS: Record<string, OpsStatus> = {
  pending_confirmation: "received",
  confirmed: "confirmed",
  preparing: "picking",
  ready_for_delivery: "ready",
  out_for_delivery: "out_for_delivery",
  delivered: "delivered",
  cancelled: "cancelled",
};

/** Status legado → operacional. Desconhecido/vazio → `null` (não inventa). */
export function legacyToOps(legacy: string | null | undefined): OpsStatus | null {
  if (!legacy) return null;
  return LEGACY_TO_OPS[legacy.trim().toLowerCase()] ?? null;
}

const OPS_TO_LEGACY: Record<OpsStatus, LegacyStatus> = {
  received: "pending_confirmation",
  awaiting_payment: "pending_confirmation",
  confirmed: "confirmed",
  picking: "preparing",
  awaiting_substitution: "preparing",
  checked: "preparing",
  packed: "preparing",
  ready: "ready_for_delivery",
  out_for_delivery: "out_for_delivery",
  delivered: "delivered",
  cancelled: "cancelled",
};

/** Status operacional → legado persistido (função total). */
export function opsToLegacy(status: OpsStatus): LegacyStatus {
  return OPS_TO_LEGACY[status];
}

// ---------------------------------------------------------------------------
// Transições do fluxo
// ---------------------------------------------------------------------------

export type FulfillmentType = "delivery" | "pickup";

export const OPS_TRANSITIONS: Record<OpsStatus, readonly OpsStatus[]> = {
  received: ["awaiting_payment", "confirmed", "cancelled"],
  awaiting_payment: ["confirmed", "cancelled"],
  confirmed: ["picking", "cancelled"],
  picking: ["awaiting_substitution", "checked", "cancelled"],
  awaiting_substitution: ["picking", "cancelled"],
  checked: ["packed", "picking", "cancelled"],
  packed: ["ready", "cancelled"],
  ready: ["out_for_delivery", "delivered", "cancelled"],
  out_for_delivery: ["delivered"],
  delivered: [],
  cancelled: [],
};

export function isTerminalStatus(status: OpsStatus): boolean {
  return status === "delivered" || status === "cancelled";
}

/**
 * Pode ir de `from` para `to`?
 *
 * Guarda de fulfillment a partir de `ready`: `ready → delivered` só em
 * retirada (`pickup`) e `ready → out_for_delivery` só em entrega
 * (`delivery`). Sem `fulfillment` informado, a checagem é só estrutural
 * (ambos os ramos passam) — quem tem o pedido em mãos deve passar o
 * fulfillment para a guarda valer.
 */
export function canTransition(
  from: OpsStatus,
  to: OpsStatus,
  fulfillment?: FulfillmentType | null | undefined,
): boolean {
  if (!OPS_TRANSITIONS[from].includes(to)) return false;
  if (from === "ready" && fulfillment) {
    if (to === "delivered" && fulfillment !== "pickup") return false;
    if (to === "out_for_delivery" && fulfillment !== "delivery") return false;
  }
  return true;
}

/** Próximos status possíveis a partir de `from` (já com a guarda de fulfillment). */
export function allowedTransitions(
  from: OpsStatus,
  fulfillment?: FulfillmentType | null | undefined,
): OpsStatus[] {
  return OPS_TRANSITIONS[from].filter((to) => canTransition(from, to, fulfillment));
}

// ---------------------------------------------------------------------------
// Resumo do pedido, filtros e fila por prioridade
// ---------------------------------------------------------------------------

export type OpsPriority = "high" | "normal" | "low";

export const OPS_PRIORITY_LABELS: Record<OpsPriority, string> = {
  high: "Alta",
  normal: "Normal",
  low: "Baixa",
};

/** Linha mínima da fila operacional (o que a tela lista/filtra/ordena). */
export type OrderOpsSummary = {
  id: string;
  status: OpsStatus;
  /** ISO 8601 de criação do pedido. */
  createdAt: string;
  customerName?: string | null | undefined;
  /** Status financeiro (ex.: "pending", "paid") — texto livre do provedor/banco. */
  paymentStatus?: string | null | undefined;
  /** Método (ex.: "pix", "card", "cash") — texto livre do provedor/banco. */
  paymentMethod?: string | null | undefined;
  fulfillment: FulfillmentType;
  assigneeId?: string | null | undefined;
  priority?: OpsPriority | undefined;
  /** Versão para concorrência otimista (ver `isStaleVersion`). */
  version?: number | undefined;
};

export type OrderFilters = {
  status?: OpsStatus | readonly OpsStatus[] | undefined;
  /**
   * Limites de data sobre `createdAt`, inclusivos. ISO completo compara o
   * instante; só a data ("2026-12-29") compara a data UTC do pedido.
   * Limite inválido é ignorado.
   */
  dateFrom?: string | undefined;
  dateTo?: string | undefined;
  /** Busca por cliente: substring sem caixa/acento no nome ou no id. */
  customer?: string | undefined;
  /** Exato, sem caixa. */
  paymentStatus?: string | readonly string[] | undefined;
  /** Exato, sem caixa. */
  paymentMethod?: string | readonly string[] | undefined;
  fulfillment?: FulfillmentType | readonly FulfillmentType[] | undefined;
  /** `undefined` = sem filtro; `null` = só sem responsável; texto = esse responsável. */
  assigneeId?: string | null | undefined;
  priority?: OpsPriority | readonly OpsPriority[] | undefined;
};

function toArray<T>(value: T | readonly T[] | undefined): readonly T[] | null {
  if (value === undefined) return null;
  return Array.isArray(value) ? value : [value as T];
}

function normalizeText(value: string): string {
  return value.normalize("NFD").replace(/\p{M}/gu, "").trim().toLowerCase();
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

function matchesDateBound(createdAtMs: number, bound: string, kind: "from" | "to"): boolean {
  if (DATE_ONLY.test(bound)) {
    const day = new Date(createdAtMs).toISOString().slice(0, 10);
    return kind === "from" ? day >= bound : day <= bound;
  }
  const boundMs = Date.parse(bound);
  if (Number.isNaN(boundMs)) return true; // limite inválido não filtra
  return kind === "from" ? createdAtMs >= boundMs : createdAtMs <= boundMs;
}

/** Filtra a fila (todos os filtros combinam com E). Não muta a entrada. */
export function filterOrders(
  orders: readonly OrderOpsSummary[],
  filters: OrderFilters,
): OrderOpsSummary[] {
  const statuses = toArray(filters.status);
  const paymentStatuses = toArray(filters.paymentStatus)?.map(normalizeText);
  const paymentMethods = toArray(filters.paymentMethod)?.map(normalizeText);
  const fulfillments = toArray(filters.fulfillment);
  const priorities = toArray(filters.priority);
  const customer = filters.customer ? normalizeText(filters.customer) : "";

  return orders.filter((order) => {
    if (statuses && !statuses.includes(order.status)) return false;
    if (fulfillments && !fulfillments.includes(order.fulfillment)) return false;
    if (priorities && !priorities.includes(order.priority ?? "normal")) return false;

    if (filters.assigneeId !== undefined) {
      const assignee = order.assigneeId?.trim() ? order.assigneeId : null;
      if (assignee !== filters.assigneeId) return false;
    }

    if (paymentStatuses) {
      if (!order.paymentStatus || !paymentStatuses.includes(normalizeText(order.paymentStatus))) {
        return false;
      }
    }
    if (paymentMethods) {
      if (!order.paymentMethod || !paymentMethods.includes(normalizeText(order.paymentMethod))) {
        return false;
      }
    }

    if (customer) {
      const name = order.customerName ? normalizeText(order.customerName) : "";
      if (!name.includes(customer) && !normalizeText(order.id).includes(customer)) return false;
    }

    if (filters.dateFrom || filters.dateTo) {
      const createdMs = Date.parse(order.createdAt);
      if (Number.isNaN(createdMs)) return false;
      if (filters.dateFrom && !matchesDateBound(createdMs, filters.dateFrom, "from")) return false;
      if (filters.dateTo && !matchesDateBound(createdMs, filters.dateTo, "to")) return false;
    }

    return true;
  });
}

const PRIORITY_RANK: Record<OpsPriority, number> = { high: 0, normal: 1, low: 2 };

/**
 * Comparador da fila: prioridade alta → normal → baixa (sem prioridade =
 * normal); dentro da mesma, o mais antigo primeiro. Data inválida vai
 * para o fim do grupo; desempate final pelo id (ordem determinística).
 */
export function compareByPriority(a: OrderOpsSummary, b: OrderOpsSummary): number {
  const rankDiff = PRIORITY_RANK[a.priority ?? "normal"] - PRIORITY_RANK[b.priority ?? "normal"];
  if (rankDiff !== 0) return rankDiff;
  const aMs = Date.parse(a.createdAt);
  const bMs = Date.parse(b.createdAt);
  const aTime = Number.isNaN(aMs) ? Number.POSITIVE_INFINITY : aMs;
  const bTime = Number.isNaN(bMs) ? Number.POSITIVE_INFINITY : bMs;
  if (aTime !== bTime) return aTime - bTime;
  return a.id.localeCompare(b.id);
}

/** Nova lista ordenada pela fila de prioridade. Não muta a entrada. */
export function sortPriority(orders: readonly OrderOpsSummary[]): OrderOpsSummary[] {
  return [...orders].sort(compareByPriority);
}

export const DEFAULT_PRIORITY_THRESHOLD_MINUTES = 30;

export type DerivePriorityConfig = {
  /** Idade (min) acima da qual o pedido em espera vira prioridade alta. */
  thresholdMinutes?: number | undefined;
  /** Status sujeitos à escalada por idade. */
  escalateStatuses?: readonly OpsStatus[] | undefined;
};

const DEFAULT_ESCALATE_STATUSES: readonly OpsStatus[] = [
  "received",
  "awaiting_payment",
  "awaiting_substitution",
];

/**
 * Prioridade derivada só da idade + status (nada de valor/cliente):
 * pedido parado num status de espera há mais que o limite vira "high".
 * Fora isso, vale a prioridade já marcada (ou "normal"). Nunca rebaixa.
 */
export function derivePriority(
  order: Pick<OrderOpsSummary, "status" | "createdAt" | "priority">,
  now: Date | string | number,
  config?: DerivePriorityConfig | undefined,
): OpsPriority {
  const current = order.priority ?? "normal";
  const escalateStatuses = config?.escalateStatuses ?? DEFAULT_ESCALATE_STATUSES;
  if (!escalateStatuses.includes(order.status)) return current;

  const rawThreshold = config?.thresholdMinutes;
  const thresholdMinutes =
    rawThreshold === undefined || Number.isNaN(rawThreshold)
      ? DEFAULT_PRIORITY_THRESHOLD_MINUTES
      : Math.max(0, rawThreshold);

  const createdMs = Date.parse(order.createdAt);
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  if (Number.isNaN(createdMs) || Number.isNaN(nowMs)) return current;

  const ageMinutes = (nowMs - createdMs) / 60_000;
  return ageMinutes > thresholdMinutes ? "high" : current;
}

/**
 * Pedidos novos em relação aos ids já conhecidos (para alerta sonoro/visual).
 * Preserva a ordem de chegada e deduplica por id (vale a primeira ocorrência).
 */
export function detectNewOrders<T extends { id: string }>(
  prevIds: Iterable<string>,
  orders: readonly T[],
): T[] {
  const known = new Set(prevIds);
  const seen = new Set<string>();
  const fresh: T[] = [];
  for (const order of orders) {
    if (known.has(order.id) || seen.has(order.id)) continue;
    seen.add(order.id);
    fresh.push(order);
  }
  return fresh;
}

// ---------------------------------------------------------------------------
// Separação (picking)
// ---------------------------------------------------------------------------

export type PickingUnit = "unit" | "grams";

export type PickingItem = {
  id: string;
  name: string;
  department?: string | null | undefined;
  requestedQty: number;
  pickedQty?: number | undefined;
  /** "unit" (padrão, inteiro) ou "grams" (fracionado). */
  unit?: PickingUnit | undefined;
  sku?: string | null | undefined;
  /** EAN/código de barras do produto. */
  barcode?: string | null | undefined;
  /** Marcado como indisponível na prateleira. */
  unavailable?: boolean | undefined;
};

export const NO_DEPARTMENT_LABEL = "Sem departamento";

export type PickingProgress = {
  requested: number;
  /** Soma do separado, limitada ao pedido de cada item. */
  picked: number;
  remaining: number;
  /** 0–100 inteiro: média do avanço por item (mistura unidade/gramas sem distorcer). */
  percent: number;
  complete: boolean;
  /** Começou a separar, mas ainda não completou. */
  partial: boolean;
  itemCount: number;
  completedItems: number;
  unavailableItems: number;
};

function clampedPicked(item: PickingItem): number {
  const requested = Number.isFinite(item.requestedQty) ? Math.max(0, item.requestedQty) : 0;
  const picked = Number.isFinite(item.pickedQty) ? Math.max(0, item.pickedQty ?? 0) : 0;
  return Math.min(picked, requested);
}

export type PickingItemState = "pending" | "partial" | "complete" | "unavailable";

/** Estado de um item: completo vence; indisponível só se não completou. */
export function itemPickingState(item: PickingItem): PickingItemState {
  const requested = Number.isFinite(item.requestedQty) ? Math.max(0, item.requestedQty) : 0;
  const picked = clampedPicked(item);
  if (picked >= requested) return "complete";
  if (item.unavailable) return "unavailable";
  return picked > 0 ? "partial" : "pending";
}

/** Progresso da separação. Lista vazia = completa (100%, nada a separar). */
export function pickingProgress(items: readonly PickingItem[]): PickingProgress {
  let requested = 0;
  let picked = 0;
  let ratioSum = 0;
  let ratioCount = 0;
  let completedItems = 0;
  let unavailableItems = 0;

  for (const item of items) {
    const req = Number.isFinite(item.requestedQty) ? Math.max(0, item.requestedQty) : 0;
    const got = clampedPicked(item);
    requested += req;
    picked += got;
    if (req > 0) {
      ratioSum += got / req;
      ratioCount += 1;
    }
    const state = itemPickingState(item);
    if (state === "complete") completedItems += 1;
    if (state === "unavailable") unavailableItems += 1;
  }

  const complete = completedItems === items.length;
  return {
    requested,
    picked,
    remaining: requested - picked,
    percent: ratioCount === 0 ? 100 : Math.round((ratioSum / ratioCount) * 100),
    complete,
    partial: !complete && picked > 0,
    itemCount: items.length,
    completedItems,
    unavailableItems,
  };
}

export type PickingDepartmentGroup = {
  department: string;
  items: PickingItem[];
  progress: PickingProgress;
};

/**
 * Agrupa por departamento na ordem em que aparecem; vazio/nulo cai em
 * "Sem departamento". Cada grupo já traz o próprio progresso.
 */
export function groupPickingByDepartment(items: readonly PickingItem[]): PickingDepartmentGroup[] {
  const groups = new Map<string, PickingItem[]>();
  for (const item of items) {
    const department = item.department?.trim() ? item.department.trim() : NO_DEPARTMENT_LABEL;
    const bucket = groups.get(department);
    if (bucket) bucket.push(item);
    else groups.set(department, [item]);
  }
  return [...groups.entries()].map(([department, groupItems]) => ({
    department,
    items: groupItems,
    progress: pickingProgress(groupItems),
  }));
}

export type PickedQtyValidation =
  | { ok: true }
  | {
      ok: false;
      reason:
        "invalid_requested" | "invalid_picked" | "negative" | "exceeds_requested" | "not_integer";
    };

/**
 * Valida a quantidade separada: entre 0 e o pedido (inclusive).
 * Unidade exige inteiro; gramas aceita fracionado.
 */
export function validatePickedQty(
  requestedQty: number,
  pickedQty: number,
  unit: PickingUnit = "unit",
): PickedQtyValidation {
  if (!Number.isFinite(requestedQty) || requestedQty < 0) {
    return { ok: false, reason: "invalid_requested" };
  }
  if (unit === "unit" && !Number.isInteger(requestedQty)) {
    return { ok: false, reason: "invalid_requested" };
  }
  if (!Number.isFinite(pickedQty)) return { ok: false, reason: "invalid_picked" };
  if (pickedQty < 0) return { ok: false, reason: "negative" };
  if (unit === "unit" && !Number.isInteger(pickedQty)) {
    return { ok: false, reason: "not_integer" };
  }
  if (pickedQty > requestedQty + 1e-9) return { ok: false, reason: "exceeds_requested" };
  return { ok: true };
}

/** Normaliza código para comparação: sem espaços/hífens/pontos, caixa alta. */
export function normalizeBarcode(code: string): string {
  return code.replace(/[\s\-_.]/g, "").toUpperCase();
}

function codesMatch(a: string, b: string): boolean {
  if (a === b) return true;
  // UPC-A (12) vs EAN-13 (13 com zero à esquerda) do mesmo produto.
  if (/^\d{8,}$/.test(a) && /^\d{8,}$/.test(b)) {
    return a.replace(/^0+/, "") === b.replace(/^0+/, "");
  }
  return false;
}

function isCodeList(codes: unknown): codes is readonly (string | null | undefined)[] {
  return Array.isArray(codes);
}

/**
 * O código lido (scanner/teclado) confere com o item? Aceita os códigos
 * do item como objeto { barcode, sku }, texto único ou lista. Comparação
 * normalizada (caixa, espaços e hífens ignorados). Leitura vazia nunca confere.
 */
export function barcodeMatch(
  codes:
    | string
    | readonly (string | null | undefined)[]
    | {
        barcode?: string | null | undefined;
        ean?: string | null | undefined;
        sku?: string | null | undefined;
      },
  scanned: string,
): boolean {
  const scannedNormalized = normalizeBarcode(scanned ?? "");
  if (!scannedNormalized) return false;

  const candidates: (string | null | undefined)[] =
    typeof codes === "string"
      ? [codes]
      : isCodeList(codes)
        ? [...codes]
        : [codes.barcode, codes.ean, codes.sku];

  return candidates.some((candidate) => {
    if (!candidate) return false;
    const normalized = normalizeBarcode(candidate);
    return normalized !== "" && codesMatch(normalized, scannedNormalized);
  });
}

// ---------------------------------------------------------------------------
// Substituição
// ---------------------------------------------------------------------------

export type SubstitutionPreference = "contact_me" | "replace_similar" | "remove_item";

export type SubstitutionAction = "require_approval" | "auto_equivalent" | "remove";

/**
 * Ação a partir da preferência do cliente. Preferência desconhecida/ausente
 * cai em "require_approval" — nunca substitui nem remove sem o cliente saber.
 */
export function substitutionAction(
  preference: SubstitutionPreference | string | null | undefined,
): SubstitutionAction {
  switch (preference) {
    case "replace_similar":
      return "auto_equivalent";
    case "remove_item":
      return "remove";
    case "contact_me":
    default:
      return "require_approval";
  }
}

/** Diferença de preço em centavos: substituto − original (positivo = mais caro). */
export function priceDiffCents(originalCents: number, substituteCents: number): number {
  return Math.round(substituteCents - originalCents);
}

/**
 * O peso real exige aprovação do cliente? Compara |real − estimado| com a
 * tolerância percentual sobre o estimado; exatamente na tolerância passa.
 * Tolerância zero = qualquer diferença exige aprovação. Entrada inválida
 * (não finita/negativa) exige aprovação — nunca libera no escuro.
 */
export function weightApprovalNeeded(
  estimatedGrams: number,
  actualGrams: number,
  tolerancePercent: number,
): boolean {
  if (
    !Number.isFinite(estimatedGrams) ||
    !Number.isFinite(actualGrams) ||
    !Number.isFinite(tolerancePercent) ||
    estimatedGrams < 0 ||
    actualGrams < 0
  ) {
    return true;
  }
  const diff = Math.abs(actualGrams - estimatedGrams);
  if (diff === 0) return false;
  if (estimatedGrams === 0) return true;
  const allowed = (estimatedGrams * Math.max(0, tolerancePercent)) / 100;
  return diff > allowed + 1e-9;
}

// ---------------------------------------------------------------------------
// Concorrência otimista
// ---------------------------------------------------------------------------

/**
 * A versão que a tela leu (`expected`) ficou velha frente à atual (`current`)?
 * Versões diferentes = alguém mexeu no meio → recarregar antes de gravar.
 * Versão ausente de qualquer lado conta como velha (força recarregar).
 */
export function isStaleVersion(
  expected: number | null | undefined,
  current: number | null | undefined,
): boolean {
  if (expected === null || expected === undefined) return true;
  if (current === null || current === undefined) return true;
  return expected !== current;
}

// ---------------------------------------------------------------------------
// Preferências de alerta (localStorage)
// ---------------------------------------------------------------------------

export type AlertPrefs = {
  /** Alertar quando entra pedido novo. */
  newOrders: boolean;
  /** Tocar som no alerta. */
  sound: boolean;
  /** Notificação do navegador (exige permissão; por isso nasce desligada). */
  browserNotification: boolean;
};

export const DEFAULT_ALERT_PREFS: AlertPrefs = {
  newOrders: true,
  sound: true,
  browserNotification: false,
};

/**
 * Lê as preferências salvas (JSON do localStorage) sem nunca quebrar:
 * texto inválido, não-objeto ou campo com tipo errado cai no padrão,
 * campo a campo; chaves desconhecidas são ignoradas.
 */
export function parseAlertPrefs(raw: string | null | undefined | unknown): AlertPrefs {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    if (!raw.trim()) return { ...DEFAULT_ALERT_PREFS };
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ...DEFAULT_ALERT_PREFS };
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ...DEFAULT_ALERT_PREFS };
  }
  const record = parsed as Record<string, unknown>;
  const pick = (key: keyof AlertPrefs): boolean =>
    typeof record[key] === "boolean" ? (record[key] as boolean) : DEFAULT_ALERT_PREFS[key];
  return {
    newOrders: pick("newOrders"),
    sound: pick("sound"),
    browserNotification: pick("browserNotification"),
  };
}
