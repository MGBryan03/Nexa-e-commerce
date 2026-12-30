import { cepDigits, isCepValid, isoDay, startOfDay } from "@/lib/delivery";

/**
 * Operação (etapas 10, 13–19) — regras puras compartilhadas.
 *
 * A cotação de frete daqui é a MESMA usada pelo quote do checkout
 * (checkout.functions) e pela estimativa de promoções/cupom
 * (promo.functions): zona ativa que contém o CEP (taxa própria da
 * zona vence a padrão), frete grátis a partir do limiar sobre o
 * subtotal de mercadoria e pedido mínimo sobre o mesmo subtotal.
 * O simulador do admin chama esta função com a configuração real do
 * banco — não existe uma segunda fórmula para divergir.
 */

// ---------------------------------------------------------------------------
// 10 — Simulador de CEP / cotação oficial
// ---------------------------------------------------------------------------

export interface DeliveryQuoteSettings {
  minOrderCents: number | null;
  feeCents: number;
  freeThresholdCents: number | null;
  deliveryEnabled: boolean;
  pickupEnabled: boolean;
  minLeadMinutes: number;
  maxDaysAhead: number;
}

export interface DeliveryQuoteZone {
  name?: string | null;
  cepStart: string;
  cepEnd: string;
  feeOverrideCents: number | null;
  active?: boolean;
}

export interface DeliveryQuoteSlot {
  id: string;
  label: string;
  startHour: number;
  endHour: number;
  capacity?: number;
  weekdays: number[];
  active?: boolean;
}

export interface DeliveryWindow {
  /** yyyy-mm-dd local */
  day: string;
  slotId: string;
  label: string;
}

export interface DeliveryQuote {
  validCep: boolean;
  served: boolean;
  deliveryEnabled: boolean;
  pickupEnabled: boolean;
  zoneName: string | null;
  zoneRange: string | null;
  /** Taxa que o checkout cobraria; null = não dá para cotar. */
  feeCents: number | null;
  /** Taxa antes do frete grátis (própria da zona ou padrão). */
  baseFeeCents: number | null;
  feeSource: "zone" | "default" | null;
  freeShipping: boolean;
  freeThresholdCents: number | null;
  /** Quanto falta de subtotal para o frete grátis; null sem limiar. */
  missingForFreeCents: number | null;
  minOrderCents: number | null;
  belowMinimum: boolean;
  missingForMinimumCents: number;
  /** Próximas janelas pela regra (sem lotação: capacidade é do pedido). */
  nextWindows: DeliveryWindow[];
}

export function nextDeliveryWindows(
  slots: readonly DeliveryQuoteSlot[],
  closures: readonly { day: string }[],
  settings: Pick<DeliveryQuoteSettings, "minLeadMinutes" | "maxDaysAhead">,
  now: Date,
  limit = 4,
): DeliveryWindow[] {
  const closed = new Set(closures.map((c) => c.day));
  const out: DeliveryWindow[] = [];
  const active = slots
    .filter((s) => s.active !== false)
    .slice()
    .sort((a, b) => a.startHour - b.startHour);
  for (
    let offset = 0;
    offset <= Math.max(0, settings.maxDaysAhead) && out.length < limit;
    offset++
  ) {
    const date = startOfDay(now);
    date.setDate(date.getDate() + offset);
    if (closed.has(isoDay(date))) continue;
    for (const slot of active) {
      if (!slot.weekdays.includes(date.getDay())) continue;
      const start = new Date(date);
      start.setHours(slot.startHour, 0, 0, 0);
      if (start.getTime() - now.getTime() < settings.minLeadMinutes * 60_000) continue;
      out.push({ day: isoDay(date), slotId: slot.id, label: slot.label });
      if (out.length >= limit) break;
    }
  }
  return out;
}

export function quoteDeliveryRule(input: {
  cep: string;
  subtotalCents: number;
  settings: DeliveryQuoteSettings | null;
  zones: readonly DeliveryQuoteZone[];
  slots?: readonly DeliveryQuoteSlot[];
  closures?: readonly { day: string }[];
  now?: Date;
}): DeliveryQuote {
  const { settings } = input;
  const subtotal = Math.max(0, Math.round(input.subtotalCents));
  const validCep = isCepValid(input.cep);
  const digits = cepDigits(input.cep);
  const minOrderCents = settings?.minOrderCents ?? null;
  const base: DeliveryQuote = {
    validCep,
    served: false,
    deliveryEnabled: settings?.deliveryEnabled !== false,
    pickupEnabled: settings?.pickupEnabled !== false,
    zoneName: null,
    zoneRange: null,
    feeCents: null,
    baseFeeCents: null,
    feeSource: null,
    freeShipping: false,
    freeThresholdCents: settings?.freeThresholdCents ?? null,
    missingForFreeCents:
      settings?.freeThresholdCents == null
        ? null
        : Math.max(0, settings.freeThresholdCents - subtotal),
    minOrderCents,
    belowMinimum: minOrderCents != null && subtotal < minOrderCents,
    missingForMinimumCents: minOrderCents == null ? 0 : Math.max(0, minOrderCents - subtotal),
    nextWindows: settings
      ? nextDeliveryWindows(
          input.slots ?? [],
          input.closures ?? [],
          settings,
          input.now ?? new Date(),
        )
      : [],
  };
  if (!settings || !validCep) return base;
  // Mesma escolha do checkout: entre zonas ativas que contêm o CEP,
  // a que tem taxa própria vence a de taxa padrão.
  const zone = input.zones
    .filter((z) => z.active !== false && digits >= z.cepStart && digits <= z.cepEnd)
    .sort((a, b) => Number(a.feeOverrideCents == null) - Number(b.feeOverrideCents == null))[0];
  if (!zone) return base;
  const baseFeeCents = zone.feeOverrideCents ?? settings.feeCents;
  const freeShipping =
    settings.freeThresholdCents != null && subtotal >= settings.freeThresholdCents;
  return {
    ...base,
    served: true,
    zoneName: zone.name ?? null,
    zoneRange: `${zone.cepStart}–${zone.cepEnd}`,
    baseFeeCents,
    feeSource: zone.feeOverrideCents != null ? "zone" : "default",
    freeShipping,
    feeCents: freeShipping ? 0 : baseFeeCents,
  };
}

// ---------------------------------------------------------------------------
// 13 — Fila de pedidos: contagem, atraso e próxima ação
// ---------------------------------------------------------------------------

export interface QueueOrderLike {
  operational_status: string;
  status?: string;
  fulfillment_type?: string | null;
  payment_method?: string | null;
  payment_status?: string | null;
  assignee_id?: string | null;
  delivery_date?: string | null;
  delivery_slot?: string | null;
  created_at: string;
}

const ACTIVE_OPS = new Set([
  "received",
  "pending_confirmation",
  "awaiting_payment",
  "confirmed",
  "preparing",
  "picking",
  "awaiting_substitution",
  "substitution_pending",
  "checked",
  "packed",
  "ready",
  "ready_for_delivery",
  "ready_for_pickup",
  "out_for_delivery",
]);

/** Fim da janela "08-10" em hora local; null se o código não é faixa. */
export function slotEndHour(slot: string | null | undefined): number | null {
  const m = slot?.match(/^(\d{1,2})-(\d{1,2})$/);
  return m ? Number(m[2]) : null;
}

/**
 * Atrasado = ainda ativo e a janela prometida já passou (dia anterior,
 * ou hoje depois do fim da faixa). Sem data prometida não inventa atraso.
 */
export function isOrderOverdue(order: QueueOrderLike, now: Date): boolean {
  if (!ACTIVE_OPS.has(order.operational_status)) return false;
  if (!order.delivery_date) return false;
  const today = isoDay(now);
  if (order.delivery_date < today) return true;
  if (order.delivery_date > today) return false;
  const end = slotEndHour(order.delivery_slot);
  return end != null && now.getHours() >= end;
}

export function nextOrderAction(order: QueueOrderLike): string {
  const pickup = order.fulfillment_type === "pickup";
  switch (order.operational_status) {
    case "received":
    case "pending_confirmation":
      return "Confirmar o pedido";
    case "awaiting_payment":
      return "Aguardar/confirmar pagamento";
    case "confirmed":
    case "preparing":
      return order.assignee_id ? "Iniciar a separação" : "Atribuir responsável e separar";
    case "picking":
      return "Separar os itens";
    case "awaiting_substitution":
    case "substitution_pending":
      return "Resolver a substituição";
    case "checked":
      return "Embalar";
    case "packed":
      return pickup ? "Deixar pronto para retirada" : "Deixar pronto p/ entrega";
    case "ready":
    case "ready_for_delivery":
      return pickup ? "Entregar no balcão" : "Atribuir entregador (Logística)";
    case "ready_for_pickup":
      return "Entregar no balcão";
    case "out_for_delivery":
      return "Aguardar prova de entrega";
    case "delivered":
      return "Concluído";
    case "cancelled":
      return "Cancelado";
    default:
      return "Abrir e conferir";
  }
}

export interface OrderQueueSummary {
  total: number;
  active: number;
  overdue: number;
  awaitingConfirmation: number;
  picking: number;
  ready: number;
  outForDelivery: number;
  unassignedActive: number;
  unpaidActive: number;
  byStatus: Record<string, number>;
}

export function orderQueueSummary(orders: readonly QueueOrderLike[], now: Date): OrderQueueSummary {
  const byStatus: Record<string, number> = {};
  let active = 0,
    overdue = 0,
    unassignedActive = 0,
    unpaidActive = 0;
  for (const o of orders) {
    byStatus[o.operational_status] = (byStatus[o.operational_status] ?? 0) + 1;
    if (!ACTIVE_OPS.has(o.operational_status)) continue;
    active++;
    if (isOrderOverdue(o, now)) overdue++;
    if (!o.assignee_id) unassignedActive++;
    if (o.payment_status !== "paid" && o.payment_status !== "partially_refunded") unpaidActive++;
  }
  const count = (...statuses: string[]) => statuses.reduce((s, st) => s + (byStatus[st] ?? 0), 0);
  return {
    total: orders.length,
    active,
    overdue,
    awaitingConfirmation: count("received", "pending_confirmation"),
    picking: count("confirmed", "preparing", "picking", "awaiting_substitution", "checked"),
    ready: count("packed", "ready", "ready_for_delivery", "ready_for_pickup"),
    outForDelivery: count("out_for_delivery"),
    unassignedActive,
    unpaidActive,
    byStatus,
  };
}

// ---------------------------------------------------------------------------
// 15 — Editor da loja: fila de qualidade + avisos de banner/categoria
// ---------------------------------------------------------------------------

export interface QualityProductLike {
  id: string;
  name: string;
  active?: boolean | null;
  status?: string | null;
  image_url?: string | null;
  unit?: string | null;
  sale_mode?: string | null;
  price?: number | string | null;
  old_price?: number | string | null;
  price_per_kg?: number | string | null;
  description?: string | null;
  short_description?: string | null;
  category_slug?: string | null;
  subcategory?: string | null;
}

export type QualityIssue =
  "sem_foto" | "sem_unidade" | "sem_descricao" | "preco_invalido" | "sem_classificacao";

export const QUALITY_ISSUE_LABEL: Record<QualityIssue, string> = {
  sem_foto: "sem foto",
  sem_unidade: "sem unidade de venda",
  sem_descricao: "sem descrição",
  preco_invalido: "preço inválido",
  sem_classificacao: "sem classificação",
};

export function productQualityIssues(
  p: QualityProductLike,
  knownCategorySlugs?: ReadonlySet<string>,
): QualityIssue[] {
  const issues: QualityIssue[] = [];
  if (!p.image_url?.trim()) issues.push("sem_foto");
  const weight = p.sale_mode === "weight";
  if (weight ? !(Number(p.price_per_kg) > 0) : !p.unit?.trim()) issues.push("sem_unidade");
  if (!p.description?.trim() && !p.short_description?.trim()) issues.push("sem_descricao");
  const price = Number(p.price);
  const old = p.old_price == null ? null : Number(p.old_price);
  if (!(price > 0) || (old != null && !(old > price))) issues.push("preco_invalido");
  if (
    !p.category_slug?.trim() ||
    (knownCategorySlugs && knownCategorySlugs.size > 0 && !knownCategorySlugs.has(p.category_slug))
  )
    issues.push("sem_classificacao");
  return issues;
}

export interface QualityQueueItem<T extends QualityProductLike> {
  product: T;
  issues: QualityIssue[];
  soldQty: number;
}

/**
 * Fila de correção: só produto ativo com pendência, quem mais vendeu
 * primeiro (corrigir o que o cliente vê), depois mais pendências.
 */
export function productQualityQueue<T extends QualityProductLike>(
  products: readonly T[],
  categories: readonly { slug: string }[],
  soldQty: Readonly<Record<string, number>>,
): {
  queue: QualityQueueItem<T>[];
  emptyCategories: string[];
  issueCounts: Record<QualityIssue, number>;
} {
  const known = new Set(categories.map((c) => c.slug));
  const active = products.filter(
    (p) => p.active !== false && p.status !== "archived" && p.status !== "inactive",
  );
  const issueCounts: Record<QualityIssue, number> = {
    sem_foto: 0,
    sem_unidade: 0,
    sem_descricao: 0,
    preco_invalido: 0,
    sem_classificacao: 0,
  };
  const queue: QualityQueueItem<T>[] = [];
  for (const product of active) {
    const issues = productQualityIssues(product, known);
    if (!issues.length) continue;
    for (const i of issues) issueCounts[i]++;
    queue.push({ product, issues, soldQty: soldQty[product.id] ?? 0 });
  }
  queue.sort(
    (a, b) =>
      b.soldQty - a.soldQty ||
      b.issues.length - a.issues.length ||
      a.product.name.localeCompare(b.product.name, "pt-BR"),
  );
  const withProducts = new Set(active.map((p) => p.category_slug));
  const emptyCategories = categories.filter((c) => !withProducts.has(c.slug)).map((c) => c.slug);
  return { queue, emptyCategories, issueCounts };
}

export interface BannerLike {
  id?: string | undefined;
  title?: string | null | undefined;
  campaign?: string | null | undefined;
  promotion_id?: string | null | undefined;
  active?: boolean | null | undefined;
  starts_at?: string | null | undefined;
  ends_at?: string | null | undefined;
}

export interface PromotionLike {
  id: string;
  name: string;
  status: string;
  endsAt?: string | null | undefined;
  ends_at?: string | null | undefined;
}

/** Banner/vitrine ativo apontando para oferta encerrada/expirada/pausada. */
export function bannerWarnings(
  banners: readonly BannerLike[],
  promotions: readonly PromotionLike[],
  now: Date,
): { banner: BannerLike; message: string }[] {
  const byId = new Map(promotions.map((p) => [p.id, p]));
  const out: { banner: BannerLike; message: string }[] = [];
  for (const b of banners) {
    if (b.active === false) continue;
    const title = b.title || b.campaign || "Banner sem título";
    if (b.ends_at && Date.parse(b.ends_at) <= now.getTime()) {
      out.push({ banner: b, message: `“${title}” está ativo, mas a janela dele já encerrou.` });
      continue;
    }
    const promo = b.promotion_id ? byId.get(b.promotion_id) : undefined;
    if (!promo) continue;
    const endsAt = promo.endsAt ?? promo.ends_at;
    if (promo.status === "ended" || (endsAt && Date.parse(endsAt) <= now.getTime()))
      out.push({
        banner: b,
        message: `“${title}” está ativo, mas a oferta “${promo.name}” já encerrou.`,
      });
    else if (promo.status !== "active")
      out.push({
        banner: b,
        message: `“${title}” está ativo, mas a oferta “${promo.name}” não está ativa (${promo.status}).`,
      });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 18/19 — Fechamento presencial por método
// ---------------------------------------------------------------------------

export interface ClosingTransactionLike {
  method: string;
  channel?: string | null;
  status: string;
  amount_cents: number;
  refunded_cents?: number | null;
  fee_cents?: number | null;
  change_for_cents?: number | null;
  sandbox?: boolean | null;
}

export interface MethodClosing {
  method: string;
  paidCount: number;
  grossCents: number;
  refundedCents: number;
  /** O que deve estar na gaveta/maquininha: bruto − devolvido. */
  expectedCents: number;
  pendingCount: number;
  pendingCents: number;
  /** Troco entregue (troco para X − total), só dinheiro pago. */
  changeGivenCents: number;
  countedCents: number | null;
  /** contado − esperado; null sem contagem informada. */
  divergenceCents: number | null;
}

export const PRESENCIAL_METHODS = ["cash", "card_on_delivery", "pix"] as const;

export function presencialClosing(
  transactions: readonly ClosingTransactionLike[],
  countedByMethod: Readonly<Record<string, number | null | undefined>> = {},
): MethodClosing[] {
  return PRESENCIAL_METHODS.map((method) => {
    const rows = transactions.filter(
      (t) => t.method === method && !t.sandbox && t.channel !== "online",
    );
    const paid = rows.filter((t) => t.status === "paid" || t.status === "partially_refunded");
    const pending = rows.filter((t) => t.status === "pending" || t.status === "processing");
    const grossCents = paid.reduce((s, t) => s + t.amount_cents, 0);
    const refundedCents = paid.reduce((s, t) => s + (t.refunded_cents ?? 0), 0);
    const expectedCents = grossCents - refundedCents;
    const counted = countedByMethod[method];
    return {
      method,
      paidCount: paid.length,
      grossCents,
      refundedCents,
      expectedCents,
      pendingCount: pending.length,
      pendingCents: pending.reduce((s, t) => s + t.amount_cents, 0),
      changeGivenCents: paid.reduce(
        (s, t) => s + Math.max(0, (t.change_for_cents ?? t.amount_cents) - t.amount_cents),
        0,
      ),
      countedCents: counted ?? null,
      divergenceCents: counted == null ? null : counted - expectedCents,
    };
  });
}

// ---------------------------------------------------------------------------
// 17 — Recompra: resumo só do que foi escolhido
// ---------------------------------------------------------------------------

export interface RepurchaseSelectionLine {
  selected: boolean;
  available: boolean;
  currentLineTotal: number | null;
  /** Total original comparável (mesma quantidade escolhida). */
  originalLineTotal: number | null;
}

export function repurchaseSelectionSummary(lines: readonly RepurchaseSelectionLine[]) {
  const chosen = lines.filter((l) => l.selected && l.available);
  const currentTotal = chosen.reduce((s, l) => s + (l.currentLineTotal ?? 0), 0);
  const comparable = chosen.filter(
    (l) => l.originalLineTotal != null && l.currentLineTotal != null,
  );
  const originalTotal = comparable.reduce((s, l) => s + (l.originalLineTotal ?? 0), 0);
  const currentComparable = comparable.reduce((s, l) => s + (l.currentLineTotal ?? 0), 0);
  return {
    selectedCount: chosen.length,
    unavailableCount: lines.filter((l) => !l.available).length,
    currentTotal: Math.round(currentTotal * 100) / 100,
    priceDifference: comparable.length
      ? Math.round((currentComparable - originalTotal) * 100) / 100
      : null,
  };
}
