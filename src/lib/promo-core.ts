/**
 * Motor puro de promoções (Fase 22) — sem React, sem rede, sem banco.
 *
 * Tudo em centavos inteiros. Nenhum total fica negativo e o desconto de
 * produtos nunca passa do subtotal. Percentuais são basis points
 * (`percentBps`: 1000 = 10%, 10000 = 100%) com arredondamento half-up
 * POR LINHA (não sobre o total), para o desconto da linha bater com o
 * que aparece no cupom/pedido.
 *
 * Semântica (contrato para UI/servidor — o servidor deve reavaliar com
 * este mesmo motor; nunca confiar em desconto vindo do navegador):
 *
 * - `unitPriceCents` é o preço final da unidade. Item por peso: quem
 *   chama converte kg→unidade antes (`weightGrams` é informativo aqui).
 * - Ordem de aplicação: `priority` decrescente; empate por `id`
 *   (determinístico). Cada promoção incide sobre o RESTANTE da linha
 *   (subtotal da linha − descontos já aplicados nela).
 * - Promoção não-acumulável (`stackable: false`) aplicada bloqueia as
 *   seguintes — exceto frete: `free_shipping` nunca bloqueia nem é
 *   bloqueada (frete é outra dimensão do total). Uma não-acumulável que
 *   vem depois de acumuláveis ainda se aplica; ela só bloqueia as
 *   próximas.
 * - `exclusiveGroup`: só a primeira aplicada do grupo vale; as demais
 *   são rejeitadas.
 * - Cupom: promoção com `couponCode` só entra se o código informado
 *   bater (trim + maiúsculas). Código informado que não casa com
 *   nenhuma promoção, ou casa com uma expirada/inválida, volta em
 *   `rejected` com o motivo. Promoção de cupom sem código informado é
 *   simplesmente ignorada (não é tentativa do cliente).
 * - Validade `startsAt`/`endsAt` são instantes (ISO ou Date), limites
 *   inclusivos. `weekdays` (0=domingo) e `startTime`/`endTime`
 *   ("HH:MM", início inclusivo, fim exclusivo; janela que cruza a
 *   meia-noite é suportada) são avaliados no `timezone` da loja via
 *   Intl. Timezone ausente/inválido cai para America/Sao_Paulo.
 * - Escopo: `productIds`, `categoryIds`, `department` e `brand`
 *   presentes se combinam com E (interseção). Sem escopo = pedido todo.
 *   Comparação de departamento/marca ignora caixa e espaços das pontas.
 * - `minOrderCents` compara com o subtotal ORIGINAL (antes de
 *   descontos). `minQty` exige quantidade elegível mínima; `maxQty`
 *   limita as unidades descontadas (consumidas na ordem das linhas;
 *   no combo, limita o número de combos).
 * - `buy_x_pay_y`: a cada grupo de `buyQty` unidades elegíveis,
 *   `buyQty - payQty` saem grátis — as mais baratas primeiro.
 * - `progressive_qty`: vale o maior tier cujo `minQty` a quantidade
 *   elegível atinge.
 * - `combo`: exige todos os `comboProductIds` no carrinho; desconto =
 *   (soma de 1 unidade de cada − `comboPriceCents`) × nº de combos
 *   (menor quantidade entre os itens), se positivo.
 * - `free_shipping`: zera o frete restante; `amountCents` limita o
 *   abatimento e `percentBps` abate um percentual do frete.
 * - `discountCents` é só desconto de produtos (≤ subtotal);
 *   `shippingDiscountCents` é o do frete. Em `applied`, o
 *   `discountCents` de um `free_shipping` é o abatimento de frete,
 *   então soma(applied) = discountCents + shippingDiscountCents.
 *   `totalCents = subtotal − discountCents + frete − shippingDiscount`.
 * - `usageLimit`/`perCustomerLimit` só são fiscalizáveis se quem chama
 *   passar o uso atual em `usage` (o motor é puro; contagem é do
 *   servidor). Sem `usage`, assume-se uso zero.
 * - Entradas manipuladas são saneadas: quantidades/preços negativos,
 *   NaN ou infinitos são descartados/clampados, percentuais acima de
 *   100% são clampados, configurações inválidas (ex.: percentual
 *   negativo, `payQty >= buyQty`, horário malformado) rejeitam a
 *   promoção com `reason: "invalid_promotion"` em vez de quebrar.
 * - `rejected[].reason` é um código estável (ver `PromoRejectReason`);
 *   a UI traduz. Promoções automáticas não aplicadas também aparecem
 *   em `rejected` com o motivo (útil p/ admin/debug; a UI filtra).
 */

export type PromotionType =
  | "percent"
  | "fixed"
  | "promo_price"
  | "buy_x_pay_y"
  | "progressive_qty"
  | "combo"
  | "department"
  | "brand"
  | "flash"
  | "first_purchase"
  | "customer_coupon"
  | "free_shipping"
  | "min_order";

export interface PromotionTier {
  minQty: number;
  percentBps: number;
}

export interface Promotion {
  id: string;
  name: string;
  description?: string | undefined;
  type: PromotionType;
  couponCode?: string | undefined;
  percentBps?: number | undefined;
  amountCents?: number | undefined;
  promoPriceCents?: number | undefined;
  buyQty?: number | undefined;
  payQty?: number | undefined;
  tiers?: PromotionTier[] | undefined;
  comboProductIds?: string[] | undefined;
  comboPriceCents?: number | undefined;
  department?: string | undefined;
  brand?: string | undefined;
  productIds?: string[] | undefined;
  categoryIds?: string[] | undefined;
  /** Instante ISO ou Date. */
  startsAt: string | Date;
  /** Instante ISO ou Date. */
  endsAt: string | Date;
  /** 0 = domingo … 6 = sábado, no timezone da loja. Vazio/ausente = todos. */
  weekdays?: number[] | undefined;
  /** "HH:MM" no timezone da loja, inclusivo. */
  startTime?: string | undefined;
  /** "HH:MM" no timezone da loja, exclusivo. */
  endTime?: string | undefined;
  timezone: string;
  usageLimit?: number | undefined;
  perCustomerLimit?: number | undefined;
  minQty?: number | undefined;
  maxQty?: number | undefined;
  minOrderCents?: number | undefined;
  audience: "all" | "first_purchase" | "specific_customer";
  customerIds?: string[] | undefined;
  /** Maior aplica primeiro. */
  priority: number;
  stackable: boolean;
  exclusiveGroup?: string | undefined;
  active: boolean;
}

export interface PromoLine {
  productId: string;
  categoryId?: string | undefined;
  department?: string | undefined;
  brand?: string | undefined;
  qty: number;
  /** Preço final da unidade, em centavos (peso já convertido). */
  unitPriceCents: number;
  weightGrams?: number | undefined;
}

export interface PromoUsage {
  /** Usos já consumidos no total. */
  total?: number | undefined;
  /** Usos já consumidos por este cliente. */
  customer?: number | undefined;
}

export interface EvaluatePromotionsInput {
  lines: PromoLine[];
  promotions: Promotion[];
  couponCode?: string | undefined;
  customerId?: string | undefined;
  isFirstPurchase?: boolean | undefined;
  deliveryFeeCents?: number | undefined;
  now?: Date | string | number | undefined;
  /** Uso atual por promotionId, para fiscalizar os limites. */
  usage?: Record<string, PromoUsage> | undefined;
}

export type PromoRejectReason =
  | "inactive"
  | "not_started"
  | "expired"
  | "weekday_not_allowed"
  | "outside_hours"
  | "invalid_coupon"
  | "invalid_promotion"
  | "duplicate_promotion"
  | "not_first_purchase"
  | "customer_not_eligible"
  | "usage_limit_reached"
  | "per_customer_limit_reached"
  | "min_order_not_met"
  | "min_qty_not_met"
  | "no_eligible_items"
  | "combo_incomplete"
  | "blocked_by_non_stackable"
  | "exclusive_group"
  | "no_discount";

export interface AppliedPromotion {
  promotionId: string;
  name: string;
  type: PromotionType;
  /** Desconto de produtos; em free_shipping, abatimento de frete. */
  discountCents: number;
  couponCode?: string | undefined;
}

export interface RejectedPromotion {
  promotionId?: string | undefined;
  code?: string | undefined;
  reason: PromoRejectReason;
  detail?: string | undefined;
}

export interface EvaluatePromotionsResult {
  subtotalCents: number;
  /** Desconto de produtos por productId (só quem teve desconto > 0). */
  lineDiscounts: Record<string, number>;
  /** Desconto total de produtos (≤ subtotal). */
  discountCents: number;
  deliveryFeeCents: number;
  shippingDiscountCents: number;
  applied: AppliedPromotion[];
  rejected: RejectedPromotion[];
  totalCents: number;
}

export type PromoStatus = "scheduled" | "active" | "expired" | "inactive";

const DEFAULT_TIMEZONE = "America/Sao_Paulo";
const MAX_QTY_PER_LINE = 999_999;
const MAX_UNIT_PRICE_CENTS = 100_000_000;

/* ------------------------------------------------------------------ */
/* Saneamento e aritmética inteira                                     */
/* ------------------------------------------------------------------ */

function toInt(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.floor(n);
}

/** Centavos saneados: inválido/negativo vira 0. */
function saneCents(value: unknown): number {
  const n = toInt(value);
  return n === null || n < 0 ? 0 : n;
}

/** Percentual em bps: null se inválido/negativo; clamp em 100%. */
function saneBps(value: unknown): number | null {
  const n = toInt(value);
  if (n === null || n < 0) return null;
  return Math.min(n, 10_000);
}

/** round(amount * bps / 10000) half-up, exato via BigInt. */
export function percentOfCents(amountCents: number, percentBps: number): number {
  const amount = saneCents(amountCents);
  const bps = saneBps(percentBps);
  if (amount === 0 || bps === null || bps === 0) return 0;
  return Number((BigInt(amount) * BigInt(bps) + 5_000n) / 10_000n);
}

/** round(numerador / denominador) half-up para valores ≥ 0. */
function divRoundHalfUp(numerator: number, denominator: number): number {
  if (denominator <= 0 || numerator <= 0) return 0;
  return Math.floor((2 * numerator + denominator) / (2 * denominator));
}

export function normalizeCouponCode(code: string | undefined | null): string {
  return typeof code === "string" ? code.trim().toUpperCase() : "";
}

const normText = (v: string | undefined): string =>
  typeof v === "string" ? v.trim().toLocaleLowerCase("pt-BR") : "";

/**
 * Distribui `total` entre baldes proporcionalmente aos pesos, sem
 * passar dos tetos, fechando a soma exata (maior resto + redistribuição
 * do que estourar teto). Determinístico: empate pelo índice menor.
 */
function distribute(total: number, weights: number[], caps: number[]): number[] {
  const out = weights.map(() => 0);
  let remaining = Math.min(
    total,
    caps.reduce((a, b) => a + b, 0),
  );
  let open = weights.map((_, i) => i).filter((i) => (caps[i] ?? 0) > 0 && (weights[i] ?? 0) > 0);
  // Baldes com peso zero mas teto > 0 só recebem se sobrar (ex.: combo
  // com item grátis): entram numa segunda rodada com peso = teto.
  if (open.length === 0) {
    open = weights.map((_, i) => i).filter((i) => (caps[i] ?? 0) > 0);
    if (open.length === 0 || remaining <= 0) return out;
    return distribute(remaining, caps.slice(), caps);
  }
  while (remaining > 0 && open.length > 0) {
    const weightSum = open.reduce((a, i) => a + (weights[i] ?? 0), 0);
    if (weightSum <= 0) break;
    const shares = open.map((i) => {
      const exact = (remaining * (weights[i] ?? 0)) / weightSum;
      return { i, base: Math.floor(exact), frac: exact - Math.floor(exact) };
    });
    let assigned = shares.reduce((a, s) => a + s.base, 0);
    shares.sort((a, b) => b.frac - a.frac || a.i - b.i);
    for (const s of shares) {
      if (assigned >= remaining) break;
      s.base += 1;
      assigned += 1;
    }
    let leftover = 0;
    const stillOpen: number[] = [];
    for (const s of shares) {
      const room = (caps[s.i] ?? 0) - (out[s.i] ?? 0);
      const give = Math.min(s.base, room);
      out[s.i] = (out[s.i] ?? 0) + give;
      leftover += s.base - give;
      if (give < room) stillOpen.push(s.i);
    }
    if (leftover === 0) break;
    remaining = leftover;
    open = stillOpen;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Datas, timezone, status                                             */
/* ------------------------------------------------------------------ */

function toTime(value: string | Date | number | undefined): number | null {
  if (value === undefined) return null;
  const t = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(t) ? t : null;
}

function validTimezone(tz: string | undefined): string {
  if (typeof tz === "string" && tz.trim()) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tz });
      return tz;
    } catch {
      /* cai para o padrão abaixo */
    }
  }
  return DEFAULT_TIMEZONE;
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

/** Dia da semana (0=dom) e minutos do dia no timezone da loja. */
function localClock(nowMs: number, timezone: string): { weekday: number; minutes: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(nowMs));
  let weekday = 0;
  let hour = 0;
  let minute = 0;
  for (const part of parts) {
    if (part.type === "weekday") weekday = WEEKDAY_INDEX[part.value] ?? 0;
    if (part.type === "hour") hour = Number(part.value) % 24;
    if (part.type === "minute") minute = Number(part.value);
  }
  return { weekday, minutes: hour * 60 + minute };
}

/** "HH:MM" → minutos do dia; null se malformado. */
function parseHHMM(value: string | undefined): number | null | undefined {
  if (value === undefined) return undefined;
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/**
 * Status pela janela de validade (não considera weekday/horário —
 * uma promoção "active" pode estar fora do horário de hoje).
 * Data inválida ou `active: false` → "inactive".
 */
export function promoStatus(promotion: Promotion, now?: Date | string | number): PromoStatus {
  if (!promotion || promotion.active !== true) return "inactive";
  const start = toTime(promotion.startsAt);
  const end = toTime(promotion.endsAt);
  if (start === null || end === null || end < start) return "inactive";
  const nowMs = toTime(now) ?? Date.now();
  if (nowMs < start) return "scheduled";
  if (nowMs > end) return "expired";
  return "active";
}

/**
 * Alerta de venda abaixo do custo (para o admin ao cadastrar preço
 * promocional). Custo desconhecido/inválido (≤ 0) não alerta.
 */
export function belowCostWarning(priceCents: number, costCents: number): boolean {
  const price = toInt(priceCents);
  const cost = toInt(costCents);
  if (price === null || cost === null || cost <= 0) return false;
  return price < cost;
}

/* ------------------------------------------------------------------ */
/* Motor                                                               */
/* ------------------------------------------------------------------ */

interface WorkLine {
  productId: string;
  categoryId: string;
  department: string;
  brand: string;
  qty: number;
  unitPriceCents: number;
  totalCents: number;
  remainingCents: number;
  discountCents: number;
}

function sanitizeLines(lines: PromoLine[] | undefined): WorkLine[] {
  const out: WorkLine[] = [];
  if (!Array.isArray(lines)) return out;
  for (const raw of lines) {
    if (!raw || typeof raw.productId !== "string" || !raw.productId) continue;
    const qtyRaw = toInt(raw.qty);
    if (qtyRaw === null || qtyRaw <= 0) continue;
    const qty = Math.min(qtyRaw, MAX_QTY_PER_LINE);
    const unitPriceCents = Math.min(saneCents(raw.unitPriceCents), MAX_UNIT_PRICE_CENTS);
    const totalCents = qty * unitPriceCents;
    out.push({
      productId: raw.productId,
      categoryId: typeof raw.categoryId === "string" ? raw.categoryId : "",
      department: normText(raw.department),
      brand: normText(raw.brand),
      qty,
      unitPriceCents,
      totalCents,
      remainingCents: totalCents,
      discountCents: 0,
    });
  }
  return out;
}

function eligibleLines(p: Promotion, lines: WorkLine[]): WorkLine[] {
  const productIds =
    Array.isArray(p.productIds) && p.productIds.length > 0 ? new Set(p.productIds) : null;
  const categoryIds =
    Array.isArray(p.categoryIds) && p.categoryIds.length > 0 ? new Set(p.categoryIds) : null;
  const department = normText(p.department);
  const brand = normText(p.brand);
  return lines.filter((line) => {
    if (productIds && !productIds.has(line.productId)) return false;
    if (categoryIds && !categoryIds.has(line.categoryId)) return false;
    if (department && line.department !== department) return false;
    if (brand && line.brand !== brand) return false;
    return true;
  });
}

type PromoOutcome =
  | { kind: "applied"; discountCents: number }
  | { kind: "rejected"; reason: PromoRejectReason; detail?: string };

const rejected = (reason: PromoRejectReason, detail?: string): PromoOutcome =>
  detail === undefined ? { kind: "rejected", reason } : { kind: "rejected", reason, detail };

interface EvalContext {
  lines: WorkLine[];
  subtotalCents: number;
  shippingRemainingCents: number;
}

/** Aplica desconto por linha e devolve o total efetivamente abatido. */
function applyLineDiscounts(targets: WorkLine[], discounts: number[]): number {
  let total = 0;
  targets.forEach((line, i) => {
    const give = Math.max(0, Math.min(discounts[i] ?? 0, line.remainingCents));
    line.remainingCents -= give;
    line.discountCents += give;
    total += give;
  });
  return total;
}

/**
 * Unidades elegíveis respeitando maxQty, consumidas na ordem das
 * linhas: devolve quantas unidades de cada linha entram na promoção.
 */
function cappedUnits(eligible: WorkLine[], maxQty: number | null): number[] {
  let budget = maxQty ?? Number.POSITIVE_INFINITY;
  return eligible.map((line) => {
    const take = Math.max(0, Math.min(line.qty, budget));
    budget -= take;
    return take;
  });
}

/** Base (restante proporcional às unidades que entram) por linha. */
function unitBase(line: WorkLine, units: number): number {
  if (units <= 0) return 0;
  if (units >= line.qty) return line.remainingCents;
  return divRoundHalfUp(line.remainingCents * units, line.qty);
}

function percentOutcome(eligible: WorkLine[], bps: number, maxQty: number | null): PromoOutcome {
  const units = cappedUnits(eligible, maxQty);
  const discounts = eligible.map((line, i) => percentOfCents(unitBase(line, units[i] ?? 0), bps));
  const total = applyLineDiscounts(eligible, discounts);
  return total > 0 ? { kind: "applied", discountCents: total } : rejected("no_discount");
}

function fixedOutcome(
  eligible: WorkLine[],
  amountCents: number,
  maxQty: number | null,
): PromoOutcome {
  const units = cappedUnits(eligible, maxQty);
  const bases = eligible.map((line, i) => unitBase(line, units[i] ?? 0));
  const total = Math.min(
    amountCents,
    bases.reduce((a, b) => a + b, 0),
  );
  if (total <= 0) return rejected("no_discount");
  const discounts = distribute(total, bases, bases);
  const applied = applyLineDiscounts(eligible, discounts);
  return applied > 0 ? { kind: "applied", discountCents: applied } : rejected("no_discount");
}

/** Percentual se houver, senão valor fixo; null = configuração inválida. */
function percentOrFixed(p: Promotion, eligible: WorkLine[], maxQty: number | null): PromoOutcome {
  if (p.percentBps !== undefined) {
    const bps = saneBps(p.percentBps);
    if (bps === null) return rejected("invalid_promotion", "percentBps inválido");
    return percentOutcome(eligible, bps, maxQty);
  }
  if (p.amountCents !== undefined) {
    const amount = toInt(p.amountCents);
    if (amount === null || amount < 0) return rejected("invalid_promotion", "amountCents inválido");
    return fixedOutcome(eligible, amount, maxQty);
  }
  return rejected("invalid_promotion", "sem percentBps nem amountCents");
}

function evaluateOne(p: Promotion, ctx: EvalContext): PromoOutcome {
  const maxQtyRaw = p.maxQty === undefined ? null : toInt(p.maxQty);
  if (p.maxQty !== undefined && (maxQtyRaw === null || maxQtyRaw <= 0))
    return rejected("invalid_promotion", "maxQty inválido");
  const maxQty = maxQtyRaw;

  if (p.type === "free_shipping") {
    if (ctx.shippingRemainingCents <= 0) return rejected("no_discount", "sem frete a abater");
    let discount = ctx.shippingRemainingCents;
    if (p.percentBps !== undefined) {
      const bps = saneBps(p.percentBps);
      if (bps === null) return rejected("invalid_promotion", "percentBps inválido");
      discount = percentOfCents(ctx.shippingRemainingCents, bps);
    } else if (p.amountCents !== undefined) {
      const amount = toInt(p.amountCents);
      if (amount === null || amount < 0)
        return rejected("invalid_promotion", "amountCents inválido");
      discount = Math.min(amount, ctx.shippingRemainingCents);
    }
    if (discount <= 0) return rejected("no_discount");
    ctx.shippingRemainingCents -= discount;
    return { kind: "applied", discountCents: discount };
  }

  if (p.type === "combo") {
    const ids = Array.isArray(p.comboProductIds)
      ? [...new Set(p.comboProductIds.filter((id) => typeof id === "string" && id))]
      : [];
    const comboPrice = p.comboPriceCents === undefined ? null : toInt(p.comboPriceCents);
    if (ids.length === 0 || comboPrice === null || comboPrice < 0)
      return rejected("invalid_promotion", "combo sem itens ou sem preço");
    const byProduct = new Map<string, WorkLine[]>();
    for (const line of ctx.lines) {
      const list = byProduct.get(line.productId) ?? [];
      list.push(line);
      byProduct.set(line.productId, list);
    }
    if (ids.some((id) => !byProduct.has(id))) return rejected("combo_incomplete");
    const qtyOf = (id: string) => (byProduct.get(id) ?? []).reduce((a, l) => a + l.qty, 0);
    let combos = Math.min(...ids.map(qtyOf));
    if (maxQty !== null) combos = Math.min(combos, maxQty);
    if (combos <= 0) return rejected("combo_incomplete");
    // Preço de referência: 1 unidade de cada item (menor preço da linha
    // do produto, se houver variações com preços distintos).
    const unitOf = (id: string) =>
      Math.min(...(byProduct.get(id) ?? []).map((l) => l.unitPriceCents));
    const reference = ids.reduce((a, id) => a + unitOf(id), 0);
    const perCombo = reference - comboPrice;
    if (perCombo <= 0) return rejected("no_discount", "combo não é vantajoso");
    const targets = ids.flatMap((id) => byProduct.get(id) ?? []);
    const weights = targets.map((line) => Math.min(line.qty, combos) * line.unitPriceCents);
    const caps = targets.map((line) => line.remainingCents);
    const discounts = distribute(perCombo * combos, weights, caps);
    const total = applyLineDiscounts(targets, discounts);
    return total > 0 ? { kind: "applied", discountCents: total } : rejected("no_discount");
  }

  const eligible = eligibleLines(p, ctx.lines);
  if (eligible.length === 0) return rejected("no_eligible_items");
  const eligibleQty = eligible.reduce((a, l) => a + l.qty, 0);
  const minQty = p.minQty === undefined ? null : toInt(p.minQty);
  if (p.minQty !== undefined && (minQty === null || minQty < 0))
    return rejected("invalid_promotion", "minQty inválido");
  if (minQty !== null && eligibleQty < minQty) return rejected("min_qty_not_met");

  switch (p.type) {
    case "percent":
    case "flash": {
      if (p.percentBps === undefined) return rejected("invalid_promotion", "sem percentBps");
      const bps = saneBps(p.percentBps);
      if (bps === null) return rejected("invalid_promotion", "percentBps inválido");
      return percentOutcome(eligible, bps, maxQty);
    }
    case "fixed": {
      if (p.amountCents === undefined) return rejected("invalid_promotion", "sem amountCents");
      const amount = toInt(p.amountCents);
      if (amount === null || amount < 0)
        return rejected("invalid_promotion", "amountCents inválido");
      return fixedOutcome(eligible, amount, maxQty);
    }
    case "promo_price": {
      const promoPrice = p.promoPriceCents === undefined ? null : toInt(p.promoPriceCents);
      if (promoPrice === null || promoPrice < 0)
        return rejected("invalid_promotion", "promoPriceCents inválido");
      const units = cappedUnits(eligible, maxQty);
      const discounts = eligible.map((line, i) => {
        const take = units[i] ?? 0;
        if (take <= 0) return 0;
        const current = unitBase(line, take);
        return Math.max(0, Math.min(line.remainingCents, current - take * promoPrice));
      });
      const total = applyLineDiscounts(eligible, discounts);
      return total > 0
        ? { kind: "applied", discountCents: total }
        : rejected("no_discount", "preço atual já é menor ou igual");
    }
    case "buy_x_pay_y": {
      const buyQty = p.buyQty === undefined ? null : toInt(p.buyQty);
      const payQty = p.payQty === undefined ? null : toInt(p.payQty);
      if (buyQty === null || payQty === null || buyQty < 1 || payQty < 0 || payQty >= buyQty)
        return rejected("invalid_promotion", "buyQty/payQty inválidos");
      const considered = Math.min(eligibleQty, maxQty ?? eligibleQty);
      const groups = Math.floor(considered / buyQty);
      let freeUnits = groups * (buyQty - payQty);
      if (freeUnits <= 0) return rejected("min_qty_not_met", "sem grupo completo");
      // Unidades grátis são as mais baratas (preço unitário; empate
      // pela ordem das linhas). Desconto proporcional ao restante.
      const order = eligible
        .map((line, i) => ({ line, i }))
        .sort((a, b) => a.line.unitPriceCents - b.line.unitPriceCents || a.i - b.i);
      const discounts = eligible.map(() => 0);
      for (const { line, i } of order) {
        if (freeUnits <= 0) break;
        const take = Math.min(line.qty, freeUnits);
        freeUnits -= take;
        discounts[i] =
          take >= line.qty
            ? line.remainingCents
            : divRoundHalfUp(line.remainingCents * take, line.qty);
      }
      const total = applyLineDiscounts(eligible, discounts);
      return total > 0 ? { kind: "applied", discountCents: total } : rejected("no_discount");
    }
    case "progressive_qty": {
      const tiers = (Array.isArray(p.tiers) ? p.tiers : [])
        .map((t) => ({ minQty: toInt(t?.minQty), bps: saneBps(t?.percentBps) }))
        .filter(
          (t): t is { minQty: number; bps: number } =>
            t.minQty !== null && t.minQty >= 1 && t.bps !== null,
        )
        .sort((a, b) => a.minQty - b.minQty);
      if (tiers.length === 0) return rejected("invalid_promotion", "sem tiers válidos");
      const tier = [...tiers].reverse().find((t) => eligibleQty >= t.minQty);
      if (!tier) return rejected("min_qty_not_met", "abaixo do primeiro tier");
      return percentOutcome(eligible, tier.bps, maxQty);
    }
    case "department":
    case "brand": {
      const scope = p.type === "department" ? normText(p.department) : normText(p.brand);
      if (!scope)
        return rejected(
          "invalid_promotion",
          p.type === "department" ? "sem department" : "sem brand",
        );
      return percentOrFixed(p, eligible, maxQty);
    }
    case "first_purchase":
    case "customer_coupon":
    case "min_order":
      return percentOrFixed(p, eligible, maxQty);
    default:
      return rejected("invalid_promotion", "tipo desconhecido");
  }
}

/** Motivo de inelegibilidade prévia (antes de empilhamento), ou null. */
function gateReason(
  p: Promotion,
  input: EvaluatePromotionsInput,
  nowMs: number,
  subtotalCents: number,
): PromoRejectReason | null {
  if (p.active !== true) return "inactive";
  const start = toTime(p.startsAt);
  const end = toTime(p.endsAt);
  if (start === null || end === null || end < start) return "invalid_promotion";
  if (nowMs < start) return "not_started";
  if (nowMs > end) return "expired";

  const startMin = parseHHMM(p.startTime);
  const endMin = parseHHMM(p.endTime);
  if (startMin === null || endMin === null) return "invalid_promotion";
  const weekdays = Array.isArray(p.weekdays)
    ? p.weekdays.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    : [];
  if (weekdays.length > 0 || startMin !== undefined || endMin !== undefined) {
    const clock = localClock(nowMs, validTimezone(p.timezone));
    if (weekdays.length > 0 && !weekdays.includes(clock.weekday)) return "weekday_not_allowed";
    if (startMin !== undefined || endMin !== undefined) {
      const from = startMin ?? 0;
      const to = endMin ?? 24 * 60;
      const inside =
        from <= to
          ? clock.minutes >= from && clock.minutes < to
          : clock.minutes >= from || clock.minutes < to;
      if (!inside) return "outside_hours";
    }
  }

  if (p.audience === "first_purchase" || p.type === "first_purchase") {
    if (input.isFirstPurchase !== true) return "not_first_purchase";
  }
  const customerIds = Array.isArray(p.customerIds)
    ? p.customerIds.filter((id) => typeof id === "string" && id)
    : [];
  if (p.audience === "specific_customer" || customerIds.length > 0) {
    if (!input.customerId || !customerIds.includes(input.customerId))
      return "customer_not_eligible";
  }

  if (p.type === "min_order" && p.minOrderCents === undefined) return "invalid_promotion";
  if (p.minOrderCents !== undefined) {
    const minOrder = toInt(p.minOrderCents);
    if (minOrder === null || minOrder < 0) return "invalid_promotion";
    if (subtotalCents < minOrder) return "min_order_not_met";
  }

  const usage = input.usage?.[p.id];
  if (p.usageLimit !== undefined) {
    const limit = toInt(p.usageLimit);
    if (limit === null || limit < 0) return "invalid_promotion";
    if (saneCents(usage?.total) >= limit) return "usage_limit_reached";
  }
  if (p.perCustomerLimit !== undefined) {
    const limit = toInt(p.perCustomerLimit);
    if (limit === null || limit < 0) return "invalid_promotion";
    if (saneCents(usage?.customer) >= limit) return "per_customer_limit_reached";
  }
  return null;
}

/**
 * Elegibilidade "de vitrine" de UMA promoção, sem carrinho: janela completa
 * (starts/ends + dias da semana + horário no timezone da promoção),
 * audiência (primeira compra / cliente específico) e limites de uso quando
 * o chamador informa `usage`. Pedido mínimo NÃO entra (depende do carrinho;
 * a condição é exibida). `isFirstPurchase`/`customerId` desconhecidos
 * (visitante) devem ser omitidos pelo chamador só quando ele quer tratar
 * como inelegível; para visitante que ainda pode qualificar, filtre antes.
 */
export function promotionGateReason(
  p: Promotion,
  input: {
    now?: Date | string | number | undefined;
    customerId?: string | undefined;
    isFirstPurchase?: boolean | undefined;
    usage?: PromoUsage | undefined;
  } = {},
): PromoRejectReason | null {
  return gateReason(
    p,
    {
      lines: [],
      promotions: [p],
      ...(input.customerId ? { customerId: input.customerId } : {}),
      ...(input.isFirstPurchase !== undefined ? { isFirstPurchase: input.isFirstPurchase } : {}),
      ...(input.usage ? { usage: { [p.id]: input.usage } } : {}),
    },
    toTime(input.now) ?? Date.now(),
    Number.MAX_SAFE_INTEGER,
  );
}

export function evaluatePromotions(input: EvaluatePromotionsInput): EvaluatePromotionsResult {
  const lines = sanitizeLines(input?.lines);
  const subtotalCents = lines.reduce((a, l) => a + l.totalCents, 0);
  const deliveryFeeCents = saneCents(input?.deliveryFeeCents);
  const nowMs = toTime(input?.now) ?? Date.now();
  const informedCode = normalizeCouponCode(input?.couponCode);

  const ctx: EvalContext = {
    lines,
    subtotalCents,
    shippingRemainingCents: deliveryFeeCents,
  };
  const applied: AppliedPromotion[] = [];
  const rejectedList: RejectedPromotion[] = [];

  const promotions = (Array.isArray(input?.promotions) ? input.promotions : [])
    .filter((p) => p && typeof p.id === "string" && p.id)
    .slice()
    .sort((a, b) => {
      const pa = Number.isFinite(a.priority) ? a.priority : 0;
      const pb = Number.isFinite(b.priority) ? b.priority : 0;
      return pb - pa || a.id.localeCompare(b.id);
    });

  const seenIds = new Set<string>();
  const usedExclusiveGroups = new Set<string>();
  let blockedByNonStackable = false;
  let informedCodeMatched = false;

  for (const p of promotions) {
    const promoCode = normalizeCouponCode(p.couponCode);
    const isCouponPromo = promoCode !== "";
    if (isCouponPromo && promoCode !== informedCode) continue; // não tentada
    if (isCouponPromo) informedCodeMatched = true;

    const pushRejected = (reason: PromoRejectReason, detail?: string) => {
      const entry: RejectedPromotion = { promotionId: p.id, reason };
      if (isCouponPromo) entry.code = promoCode;
      if (detail !== undefined) entry.detail = detail;
      rejectedList.push(entry);
    };

    if (seenIds.has(p.id)) {
      pushRejected("duplicate_promotion");
      continue;
    }
    seenIds.add(p.id);

    const gate = gateReason(p, input, nowMs, subtotalCents);
    if (gate) {
      pushRejected(gate);
      continue;
    }
    if (blockedByNonStackable && p.type !== "free_shipping") {
      pushRejected("blocked_by_non_stackable");
      continue;
    }
    const group = typeof p.exclusiveGroup === "string" ? p.exclusiveGroup.trim() : "";
    if (group && usedExclusiveGroups.has(group)) {
      pushRejected("exclusive_group");
      continue;
    }

    const outcome = evaluateOne(p, ctx);
    if (outcome.kind === "rejected") {
      pushRejected(outcome.reason, outcome.detail);
      continue;
    }
    const entry: AppliedPromotion = {
      promotionId: p.id,
      name: typeof p.name === "string" ? p.name : "",
      type: p.type,
      discountCents: outcome.discountCents,
    };
    if (isCouponPromo) entry.couponCode = promoCode;
    applied.push(entry);
    if (group) usedExclusiveGroups.add(group);
    if (p.stackable !== true && p.type !== "free_shipping") blockedByNonStackable = true;
  }

  if (informedCode && !informedCodeMatched) {
    rejectedList.push({ code: informedCode, reason: "invalid_coupon" });
  }

  const lineDiscounts: Record<string, number> = {};
  let discountCents = 0;
  for (const line of lines) {
    if (line.discountCents > 0) {
      lineDiscounts[line.productId] = (lineDiscounts[line.productId] ?? 0) + line.discountCents;
      discountCents += line.discountCents;
    }
  }
  discountCents = Math.min(discountCents, subtotalCents);
  const shippingDiscountCents = deliveryFeeCents - ctx.shippingRemainingCents;

  return {
    subtotalCents,
    lineDiscounts,
    discountCents,
    deliveryFeeCents,
    shippingDiscountCents,
    applied,
    rejected: rejectedList,
    totalCents: Math.max(
      0,
      subtotalCents - discountCents + deliveryFeeCents - shippingDiscountCents,
    ),
  };
}
