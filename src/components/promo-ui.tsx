import { useCallback, useEffect, useRef, useState } from "react";
import { formatBRL } from "@/data/products";
import { useCart } from "@/lib/cart";
import { isCompleteCep, readStoredCep, subscribeStoredCep } from "@/lib/cep-storage";

/**
 * Fase 22 (promoções/cupons) — UI do cliente.
 *
 * Contrato do servidor (`@/lib/promo.functions` + `promo-schemas`):
 * - `getActivePromotions({})` -> `{ migrationApplied, promotions, banners, showcases }`
 *   (só automáticas; cupom nunca entra; sem migration 0013: listas vazias)
 * - `validateCoupon({ couponCode?, items: [{ productId, quantity, variantId?, estimatedGrams? }], cep? })`
 *     -> estimativa de automáticas + cupom opcional, com desconto de
 *     mercadoria/frete separados; sem cupom, `ok=true` mesmo com zero.
 * - admin: `listPromotions`, `savePromotion`, `deletePromotion`,
 *   `duplicatePromotion`, `setPromotionStatus`, `getPromotionPerformance({id})`,
 *   `savePromotionBanner`/`savePromotionShowcase` (aliases abaixo aceitam os
 *   nomes do contrato original: listPromotionsAdmin/promotionPerformance)
 * - `placeOrder` aceita `couponCode` opcional.
 *
 * As funções são carregadas dinamicamente e as respostas normalizadas de
 * forma tolerante (camelCase/snake_case), no padrão do StockPanel: se o
 * módulo/migration ainda não existir no ambiente, a loja segue com a
 * promoção legada (`oldPrice`) e o cupom mostra erro honesto — nunca um
 * desconto inventado. O desconto exibido é só estimativa do servidor,
 * confirmada no fechamento; o carrinho guarda apenas o código do cupom.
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
  | "min_order"
  | string;

export type Promotion = {
  id: string;
  name: string;
  description?: string | undefined;
  type: PromotionType;
  status: string;
  code?: string | undefined;
  discountPercent?: number | undefined;
  discountCents?: number | undefined;
  buyQty?: number | undefined;
  getQty?: number | undefined;
  payQty?: number | undefined;
  promoPriceCents?: number | undefined;
  bundlePriceCents?: number | undefined;
  tiers?: { minQty: number; percent: number }[] | undefined;
  weekdays?: number[] | undefined;
  startTime?: string | undefined;
  endTime?: string | undefined;
  minQty?: number | undefined;
  departmentSlugs: string[];
  brands: string[];
  minSubtotalCents?: number | undefined;
  maxDiscountCents?: number | undefined;
  startsAt?: string | undefined;
  endsAt?: string | undefined;
  priority: number;
  stackable: boolean;
  exclusive: boolean;
  usageLimit?: number | undefined;
  usageLimitPerCustomer?: number | undefined;
  firstPurchaseOnly: boolean;
  freeShipping: boolean;
  scope: "all" | "products" | "categories" | "department" | "brand";
  productIds: string[];
  categorySlugs: string[];
  bannerTitle?: string | undefined;
  bannerImageUrl?: string | undefined;
  bannerOrder?: number | undefined;
  showInShowcase: boolean;
  conditions?: string | undefined;
};

export type CouponResult = {
  ok: boolean;
  /** Total de mercadoria (automáticas + cupom). */
  discountCents: number;
  merchandiseDiscountCents: number;
  automaticDiscountCents: number;
  automaticMerchandiseDiscountCents: number;
  couponDiscountCents: number;
  couponMerchandiseDiscountCents: number;
  shippingDiscountCents: number;
  totalDiscountCents: number;
  applied: {
    id?: string | undefined;
    name: string;
    discountCents?: number | undefined;
    coupon?: boolean | undefined;
  }[];
  rejectedReason?: string | undefined;
  rejectedMessage?: string | undefined;
};

// ---------------------------------------------------------------------------
// Normalização tolerante
// ---------------------------------------------------------------------------

export type Rec = Record<string, unknown>;
export const rec = (v: unknown): Rec => (v && typeof v === "object" ? (v as Rec) : {});
export const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;
export const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v)
    ? v
    : typeof v === "string" && v.trim() && Number.isFinite(Number(v.replace(",", ".")))
      ? Number(v.replace(",", "."))
      : undefined;
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const bool = (v: unknown): boolean | undefined =>
  typeof v === "boolean" ? v : v === "true" ? true : v === "false" ? false : undefined;

export function pickList(raw: unknown, keys: string[]): unknown[] {
  if (Array.isArray(raw)) return raw;
  const r = rec(raw);
  for (const k of keys) if (Array.isArray(r[k])) return r[k] as unknown[];
  return [];
}

export const errText = (e: unknown): string =>
  e instanceof Error ? e.message : typeof e === "string" ? e : "Erro inesperado.";

const cents = (r: Rec, ...keys: string[]): number | undefined => {
  for (const k of keys) {
    const v = num(r[k]);
    if (v != null) return Math.round(v);
  }
  return undefined;
};
/** Campo em reais (ex.: 10.5) convertido para centavos, só se o *_cents faltar. */
const centsFromReais = (r: Rec, ...keys: string[]): number | undefined => {
  for (const k of keys) {
    const v = num(r[k]);
    if (v != null) return Math.round(v * 100);
  }
  return undefined;
};

const idList = (v: unknown): string[] =>
  arr(v)
    .map((x) => (typeof x === "string" ? x : (str(rec(x)["id"]) ?? str(rec(x)["slug"]))))
    .filter((x): x is string => !!x);

export function normalizePromotion(raw: unknown): Promotion | null {
  const base = rec(raw);
  // Regras podem vir aninhadas em config/rules/conditions (objeto).
  const r: Rec = { ...rec(base["config"]), ...rec(base["rules"]), ...base };
  const id = str(r["id"]) ?? str(r["promotion_id"]) ?? str(r["promotionId"]);
  const name = str(r["name"]) ?? str(r["title"]) ?? str(r["banner_title"]) ?? str(r["bannerTitle"]);
  if (!id && !name) return null;
  const type = (str(r["type"]) ?? str(r["kind"]) ?? "percentage").toLowerCase();
  const targets = arr(r["targets"]).map(rec);
  const targetValues = (kind: string, field: string) =>
    targets
      .filter((t) => t["target_type"] === kind)
      .map((t) => str(t[field]))
      .filter((x): x is string => !!x);
  const productIds = [
    ...idList(r["product_ids"] ?? r["productIds"] ?? r["products"]),
    ...targetValues("product", "product_id"),
  ];
  const categorySlugs = [
    ...idList(
      r["category_slugs"] ??
        r["categorySlugs"] ??
        r["category_ids"] ??
        r["categoryIds"] ??
        r["categories"],
    ),
    ...targetValues("category", "category_slug"),
  ];
  const departmentSlugs = [
    ...idList(r["department_slugs"] ?? r["departmentSlugs"]),
    ...(str(r["department"]) ? [str(r["department"]) as string] : []),
    ...targetValues("department", "department_slug"),
  ];
  const brands = [
    ...idList(r["brands"]),
    ...(str(r["brand"]) ? [str(r["brand"]) as string] : []),
    ...targetValues("brand", "brand"),
  ];
  const scopeRaw = (
    str(r["scope"]) ??
    str(r["target_type"]) ??
    str(r["targetType"]) ??
    ""
  ).toLowerCase();
  const scope: Promotion["scope"] =
    scopeRaw.includes("product") || productIds.length
      ? "products"
      : scopeRaw.includes("department") || departmentSlugs.length
        ? "department"
        : scopeRaw.includes("brand") || brands.length
          ? "brand"
          : scopeRaw.includes("categor") || categorySlugs.length
            ? "categories"
            : "all";
  return {
    id: id ?? name ?? "",
    name: name ?? "Promoção",
    description: str(r["description"]),
    type,
    status: (str(r["status"]) ?? "active").toLowerCase(),
    code: str(r["code"]) ?? str(r["coupon_code"]) ?? str(r["couponCode"]),
    discountPercent:
      num(r["discount_percent"]) ??
      num(r["discountPercent"]) ??
      num(r["percent"]) ??
      num(r["percentage"]) ??
      (num(r["percentBps"] ?? r["percent_bps"]) != null
        ? (num(r["percentBps"] ?? r["percent_bps"]) as number) / 100
        : undefined),
    discountCents:
      cents(r, "discount_cents", "discountCents", "amount_cents", "amountCents", "value_cents") ??
      centsFromReais(r, "discount_amount", "discountAmount", "amount", "value"),
    buyQty: num(r["buy_qty"]) ?? num(r["buyQty"]) ?? num(r["buy_quantity"]),
    getQty: num(r["get_qty"]) ?? num(r["getQty"]) ?? num(r["get_quantity"]) ?? num(r["free_qty"]),
    payQty: num(r["pay_qty"]) ?? num(r["payQty"]),
    promoPriceCents: cents(r, "promo_price_cents", "promoPriceCents"),
    bundlePriceCents:
      cents(r, "bundle_price_cents", "bundlePriceCents", "combo_price_cents", "comboPriceCents") ??
      centsFromReais(r, "bundle_price", "bundlePrice"),
    tiers: arr(rec(r["rule"])["tiers"] ?? r["tiers"])
      .map((t) => {
        const tr = rec(t);
        const minQty = num(tr["min_qty"]) ?? num(tr["minQty"]);
        const percent =
          num(tr["percent"]) ??
          (num(tr["percentBps"] ?? tr["percent_bps"]) != null
            ? (num(tr["percentBps"] ?? tr["percent_bps"]) as number) / 100
            : undefined);
        return minQty != null && percent != null ? { minQty, percent } : null;
      })
      .filter((t): t is { minQty: number; percent: number } => t != null),
    weekdays: arr(r["active_weekdays"] ?? r["weekdays"])
      .map(num)
      .filter((n): n is number => n != null),
    startTime: str(r["start_time"]) ?? str(r["startTime"]),
    endTime: str(r["end_time"]) ?? str(r["endTime"]),
    minQty: num(r["min_qty"]) ?? num(r["minQty"]),
    departmentSlugs,
    brands,
    minSubtotalCents:
      cents(
        r,
        "min_subtotal_cents",
        "minSubtotalCents",
        "min_order_cents",
        "minOrderCents",
        "minimum_cents",
      ) ?? centsFromReais(r, "min_subtotal", "minSubtotal", "minimum_order"),
    maxDiscountCents:
      cents(r, "max_discount_cents", "maxDiscountCents") ??
      centsFromReais(r, "max_discount", "maxDiscount"),
    startsAt:
      str(r["starts_at"]) ?? str(r["startsAt"]) ?? str(r["start_at"]) ?? str(r["valid_from"]),
    endsAt: str(r["ends_at"]) ?? str(r["endsAt"]) ?? str(r["end_at"]) ?? str(r["valid_until"]),
    priority: num(r["priority"]) ?? 0,
    stackable: bool(r["stackable"]) ?? bool(r["cumulative"]) ?? true,
    exclusive: bool(r["exclusive"]) ?? !!str(r["exclusiveGroup"] ?? r["exclusive_group"]),
    usageLimit:
      num(r["usage_limit_total"]) ??
      num(r["usage_limit"]) ??
      num(r["usageLimit"]) ??
      num(r["max_uses"]),
    usageLimitPerCustomer:
      num(r["usage_limit_per_customer"]) ??
      num(r["usageLimitPerCustomer"]) ??
      num(r["perCustomerLimit"]) ??
      num(r["max_uses_per_customer"]),
    firstPurchaseOnly:
      bool(r["first_purchase_only"]) ??
      bool(r["firstPurchaseOnly"]) ??
      (r["audience"] === "first_purchase" || type === "first_purchase"),
    freeShipping: bool(r["free_shipping"]) ?? bool(r["freeShipping"]) ?? type === "free_shipping",
    scope,
    productIds,
    categorySlugs,
    bannerTitle:
      str(r["banner_title"]) ??
      str(r["bannerTitle"]) ??
      str(rec(r["banner"])["title"]) ??
      str(rec(r["showcase"])["title"]),
    bannerImageUrl:
      str(r["banner_image_url"]) ??
      str(r["bannerImageUrl"]) ??
      str(rec(r["banner"])["image_url"]) ??
      str(r["image_url"]),
    bannerOrder:
      num(r["banner_order"]) ??
      num(r["bannerOrder"]) ??
      num(r["display_order"]) ??
      num(rec(r["banner"])["sort_order"]) ??
      num(r["sort_order"]),
    showInShowcase:
      bool(r["show_in_showcase"]) ??
      bool(r["showInShowcase"]) ??
      bool(r["show_on_home"]) ??
      bool(r["vitrine"]) ??
      false,
    conditions:
      typeof r["conditions"] === "string" ? (r["conditions"] as string) : str(r["conditions_text"]),
  };
}

export function normalizePromotions(raw: unknown): Promotion[] {
  return pickList(raw, ["promotions", "items", "rows", "data", "active"])
    .map(normalizePromotion)
    .filter((p): p is Promotion => p != null);
}

export function normalizeCouponResult(raw: unknown): CouponResult {
  const r = rec(raw);
  const rejectedRaw = r["rejected"];
  const rejectedReason =
    str(r["rejected_reason"]) ??
    str(r["rejectedReason"]) ??
    str(r["reason"]) ??
    str(r["error"]) ??
    (typeof rejectedRaw === "string"
      ? rejectedRaw
      : (str(rec(rejectedRaw)["reason"]) ??
        str(rec(rejectedRaw)["message"]) ??
        str(arr(rejectedRaw)[0] && rec(arr(rejectedRaw)[0])["reason"])));
  const applied = pickList(r["applied"] ?? r["applied_promotions"], ["applied", "items"]).map(
    (x) => {
      const a = rec(x);
      return {
        id: str(a["id"]) ?? str(a["promotion_id"]),
        name:
          str(a["name"]) ?? str(a["title"]) ?? (typeof x === "string" ? x : "Promoção aplicada"),
        discountCents: cents(a, "discount_cents", "discountCents"),
        coupon: bool(a["coupon"]),
      };
    },
  );
  const merchandiseDiscountCents =
    cents(r, "merchandise_discount_cents", "merchandiseDiscountCents") ??
    cents(r, "discount_cents", "discountCents") ??
    0;
  const shippingDiscountCents =
    cents(r, "shipping_discount_cents", "shippingDiscountCents", "free_shipping_cents") ?? 0;
  const couponDiscountCents = cents(r, "coupon_discount_cents", "couponDiscountCents") ?? 0;
  const couponMerchandiseDiscountCents =
    cents(r, "coupon_merchandise_discount_cents", "couponMerchandiseDiscountCents") ?? 0;
  const automaticMerchandiseDiscountCents =
    cents(r, "automatic_merchandise_discount_cents", "automaticMerchandiseDiscountCents") ??
    Math.max(0, merchandiseDiscountCents - couponMerchandiseDiscountCents);
  const automaticDiscountCents =
    cents(r, "automatic_discount_cents", "automaticDiscountCents") ??
    automaticMerchandiseDiscountCents;
  const totalDiscountCents =
    cents(r, "total_discount_cents", "totalDiscountCents") ??
    merchandiseDiscountCents + shippingDiscountCents;
  const ok =
    bool(r["ok"]) ??
    bool(r["valid"]) ??
    (merchandiseDiscountCents > 0 || shippingDiscountCents > 0 || applied.length > 0);
  return {
    ok: ok && !rejectedReason,
    discountCents: merchandiseDiscountCents,
    merchandiseDiscountCents,
    automaticDiscountCents,
    automaticMerchandiseDiscountCents,
    couponDiscountCents,
    couponMerchandiseDiscountCents,
    shippingDiscountCents,
    totalDiscountCents,
    applied,
    rejectedReason,
    rejectedMessage: str(r["message"]),
  };
}

// ---------------------------------------------------------------------------
// Descrição honesta (condições/validade, sem contador nem escassez inventada)
// ---------------------------------------------------------------------------

export const TYPE_LABEL: Record<string, string> = {
  percent: "Percentual de desconto",
  fixed: "Valor fixo de desconto",
  promo_price: "Preço promocional",
  buy_x_pay_y: "Leve X, pague Y",
  progressive_qty: "Desconto progressivo por quantidade",
  combo: "Combo",
  department: "Departamento",
  brand: "Marca",
  flash: "Oferta relâmpago (janela de horário)",
  first_purchase: "Primeira compra",
  customer_coupon: "Cupom de cliente",
  free_shipping: "Entrega grátis",
  min_order: "Pedido mínimo",
};

export function describePromotion(p: Promotion): string {
  const parts: string[] = [];
  if (p.type === "buy_x_pay_y" && p.buyQty && p.payQty != null)
    parts.push(`Leve ${p.buyQty}, pague ${p.payQty}`);
  else if (p.type === "promo_price" && p.promoPriceCents != null)
    parts.push(`Por ${formatBRL(p.promoPriceCents / 100)}`);
  else if (p.type === "combo" && (p.bundlePriceCents ?? p.promoPriceCents) != null)
    parts.push(
      `Combo por ${formatBRL(((p.bundlePriceCents ?? p.promoPriceCents) as number) / 100)}`,
    );
  else if (p.type === "progressive_qty" && p.tiers?.length)
    parts.push(p.tiers.map((t) => `${t.percent}% a partir de ${t.minQty} un.`).join(", "));
  else if (p.freeShipping && p.discountPercent == null && p.discountCents == null)
    parts.push("Entrega grátis");
  else if (p.discountPercent != null) parts.push(`${p.discountPercent}% de desconto`);
  else if (p.discountCents != null) parts.push(`${formatBRL(p.discountCents / 100)} de desconto`);
  if (p.freeShipping && !parts.includes("Entrega grátis")) parts.push("entrega grátis");
  if (p.firstPurchaseOnly) parts.push("na primeira compra");
  if (p.code) parts.push(`com o cupom ${p.code}`);
  return parts.join(" · ") || TYPE_LABEL[p.type] || "Promoção";
}

const fmtDate = (iso?: string): string | undefined => {
  if (!iso) return undefined;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? undefined : d.toLocaleDateString("pt-BR");
};

export function validityLabel(p: Promotion): string | undefined {
  const from = fmtDate(p.startsAt);
  const until = fmtDate(p.endsAt);
  if (from && until) return `Válida de ${from} até ${until}`;
  if (until) return `Válida até ${until}`;
  if (from) return `Válida a partir de ${from}`;
  return undefined;
}

export function conditionLabels(p: Promotion): string[] {
  const out: string[] = [];
  if (p.minSubtotalCents) out.push(`Pedido mínimo de ${formatBRL(p.minSubtotalCents / 100)}`);
  if (p.maxDiscountCents) out.push(`Desconto máximo de ${formatBRL(p.maxDiscountCents / 100)}`);
  if (p.scope === "products") out.push("Vale só para os produtos participantes");
  if (p.scope === "categories") out.push("Vale só para as categorias participantes");
  if (p.scope === "department") out.push("Vale só para os departamentos participantes");
  if (p.scope === "brand") out.push(`Vale só para a marca ${p.brands.join(", ")}`);
  if (p.minQty) out.push(`A partir de ${p.minQty} unidade(s)`);
  if (p.weekdays?.length) {
    const days = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];
    out.push(`Dias: ${p.weekdays.map((d) => days[d] ?? d).join(", ")}`);
  }
  if (p.startTime && p.endTime)
    out.push(`Horário: ${p.startTime.slice(0, 5)}–${p.endTime.slice(0, 5)}`);
  if (!p.stackable || p.exclusive) out.push("Não acumula com outras promoções");
  const v = validityLabel(p);
  if (v) out.push(v);
  if (p.conditions) out.push(p.conditions);
  return out;
}

export function promotionAppliesTo(
  p: Promotion,
  product: {
    id: string;
    category: string;
    brand?: string | undefined;
    subcategory?: string | undefined;
  },
): boolean {
  if (p.scope === "products") return p.productIds.includes(product.id);
  if (p.scope === "department") return p.departmentSlugs.includes(product.category);
  if (p.scope === "categories")
    return !!product.subcategory && p.categorySlugs.includes(product.subcategory);
  if (p.scope === "brand")
    return (
      !!product.brand &&
      p.brands.some((b) => b.toLowerCase() === (product.brand as string).toLowerCase())
    );
  return true;
}

const REJECTED_LABEL: Record<string, string> = {
  not_found: "Cupom não encontrado. Confira o código digitado.",
  invalid: "Cupom inválido. Confira o código digitado.",
  invalid_coupon: "Cupom inválido. Confira o código digitado.",
  expired: "Este cupom já venceu.",
  coupon_expired: "Este cupom já venceu.",
  not_started: "Este cupom ainda não começou a valer.",
  not_active: "Este cupom não está ativo no momento.",
  inactive: "Este cupom não está ativo no momento.",
  usage_limit: "Este cupom já atingiu o limite de usos.",
  usage_limit_reached: "Este cupom já atingiu o limite de usos.",
  per_customer_limit: "Você já usou este cupom o número máximo de vezes.",
  min_subtotal: "O carrinho ainda não atingiu o valor mínimo deste cupom.",
  below_minimum: "O carrinho ainda não atingiu o valor mínimo deste cupom.",
  not_applicable: "Este cupom não vale para os itens do carrinho.",
  no_eligible_items: "Nenhum item do carrinho participa desta promoção.",
  first_purchase_only: "Este cupom vale só na primeira compra.",
  login_required: "Entre na sua conta para usar este cupom.",
  exclusive_conflict: "Este cupom não acumula com outra promoção já aplicada.",
  customer_limit: "Você já usou este cupom o máximo de vezes permitido.",
  per_customer_limit_reached: "Você já usou este cupom o máximo de vezes permitido.",
  min_order: "O pedido não atingiu o valor mínimo deste cupom.",
  min_order_not_met: "O pedido não atingiu o valor mínimo deste cupom.",
  min_qty_not_met: "A quantidade mínima desta promoção ainda não foi atingida.",
  customer_mismatch: "Este cupom é exclusivo de outro cliente.",
  customer_not_eligible: "Este cupom é exclusivo de outro cliente.",
  not_first_purchase: "Este cupom vale só na primeira compra.",
  coupon_unavailable: "Cupom indisponível: o módulo de promoções ainda não foi ativado nesta loja.",
  weekday_not_allowed: "Esta promoção não vale hoje.",
  outside_hours: "Esta promoção vale só em horário específico.",
  blocked_by_non_stackable: "Este cupom não acumula com outra promoção já aplicada.",
  exclusive_group: "Este cupom não acumula com outra promoção já aplicada.",
  no_discount: "Este cupom não gera desconto neste carrinho.",
  combo_incomplete: "O combo está incompleto no carrinho.",
};

export function rejectedReasonLabel(reason?: string): string {
  if (!reason) return "O cupom não pôde ser aplicado a este carrinho.";
  const key = reason
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  // Motivo já em português/frase completa vindo do servidor: mostra como veio.
  return (
    REJECTED_LABEL[key] ??
    (reason.includes(" ") ? reason : "O cupom não pôde ser aplicado a este carrinho.")
  );
}

// ---------------------------------------------------------------------------
// Carregamento das server functions (contrato; ausência = fallback honesto)
// ---------------------------------------------------------------------------

export type PromoServerCall = (args: { data: Rec }) => Promise<unknown>;
export type PromoServerFns = Record<string, PromoServerCall>;

let fnsPromise: Promise<PromoServerFns> | null = null;
export function loadPromoFns(): Promise<PromoServerFns> {
  fnsPromise ??= (async () => {
    const mod = (await import("../lib/promo.functions")) as Rec;
    const fns: PromoServerFns = {};
    for (const name of [
      "getActivePromotions",
      "validateCoupon",
      "estimatePromotions",
      "listPromotionsAdmin",
      "savePromotion",
      "deletePromotion",
      "duplicatePromotion",
      "setPromotionStatus",
      "promotionPerformance",
      "savePromotionBanner",
      "savePromotionShowcase",
      "listPromotionMedia",
      "listPromotions",
      "getPromotionPerformance",
      "listPromotionBanners",
      "listPromotionShowcases",
    ])
      if (typeof mod[name] === "function") fns[name] = mod[name] as PromoServerCall;
    // Aliases do contrato original -> nomes reais do servidor.
    if (!fns["listPromotionsAdmin"] && fns["listPromotions"])
      fns["listPromotionsAdmin"] = fns["listPromotions"];
    if (!fns["promotionPerformance"] && fns["getPromotionPerformance"])
      fns["promotionPerformance"] = fns["getPromotionPerformance"];
    if (!Object.keys(fns).length)
      throw new Error("Módulo de promoções ainda não disponível no servidor.");
    return fns;
  })().catch((e) => {
    fnsPromise = null; // permite tentar de novo depois que o servidor subir
    throw e;
  });
  return fnsPromise;
}

let activeCache: { at: number; promise: Promise<Promotion[]> } | null = null;
export function invalidateActivePromotionsCache() {
  activeCache = null;
}

function fetchActivePromotions(): Promise<Promotion[]> {
  if (activeCache && Date.now() - activeCache.at < 60_000) return activeCache.promise;
  const promise = loadPromoFns()
    .then((fns) => {
      if (!fns["getActivePromotions"]) throw new Error("Promoções ainda não ativadas nesta loja.");
      return fns["getActivePromotions"]({ data: {} });
    })
    .then((raw) => {
      if (rec(raw)["migrationApplied"] === false || rec(raw)["migration_applied"] === false)
        throw new Error("Módulo de promoções requer a migration 0013 (ainda não aplicada).");
      return normalizePromotions(raw);
    })
    .catch((e) => {
      activeCache = null;
      throw e;
    });
  activeCache = { at: Date.now(), promise };
  return promise;
}

/**
 * Promoções ativas para a vitrine. Sem QueryClient (cards isolados/testes) e
 * com cache de módulo (1 chamada para todos os cards). Em erro/migration
 * ausente devolve lista vazia + erro: a loja segue com o `oldPrice` legado.
 */
export function useActivePromotions() {
  const [promotions, setPromotions] = useState<Promotion[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let alive = true;
    fetchActivePromotions()
      .then((p) => alive && (setPromotions(p), setError(null)))
      .catch((e) => alive && (setPromotions([]), setError(errText(e))))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, []);
  return { promotions, error, loading };
}

// ---------------------------------------------------------------------------
// Cupom: validação no servidor (estimativa; confirmação é no fechamento)
// ---------------------------------------------------------------------------

export type CouponState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ok"; result: CouponResult }
  | { status: "rejected"; result: CouponResult }
  | { status: "error"; message: string };

const estimateCache = new Map<string, { at: number; promise: Promise<CouponResult> }>();

function fetchPromotionEstimate(sig: string, data: Rec): Promise<CouponResult> {
  const cached = estimateCache.get(sig);
  if (cached && Date.now() - cached.at < 15_000) return cached.promise;
  const promise = loadPromoFns()
    .then((fns) => {
      const fn = fns["estimatePromotions"] ?? fns["validateCoupon"];
      if (!fn) throw new Error("Estimativa de promoções ainda não ativada nesta loja.");
      return fn({ data });
    })
    .then(normalizeCouponResult)
    .catch((e) => {
      estimateCache.delete(sig);
      throw e;
    });
  estimateCache.set(sig, { at: Date.now(), promise });
  return promise;
}

export function useCouponEstimate() {
  const { items, couponCode } = useCart();
  const [state, setState] = useState<CouponState>({ status: "idle" });
  const [nonce, setNonce] = useState(0);
  const [storedCep, setStoredCep] = useState<string | null>(() => readStoredCep());
  const retry = useCallback(() => setNonce((n) => n + 1), []);
  useEffect(() => subscribeStoredCep(setStoredCep), []);
  // Contrato (promo-schemas, strict): cupom opcional; itens sem preço e
  // CEP só para o servidor estimar frete grátis. Peso: 1 pacote com
  // estimatedGrams totais (qty do carrinho são incrementos de peso).
  const payload = items.map((i) => ({
    productId: i.product.id,
    quantity: i.saleMode === "weight" ? 1 : i.qty,
    ...(i.variantId ? { variantId: i.variantId } : {}),
    ...(i.saleMode === "weight" && i.estimatedGrams ? { estimatedGrams: i.estimatedGrams } : {}),
  }));
  const cep = storedCep && isCompleteCep(storedCep) ? storedCep : undefined;
  const sig = JSON.stringify([couponCode, payload, cep, nonce]);

  useEffect(() => {
    if (!payload.length) {
      setState({ status: "idle" });
      return;
    }
    let alive = true;
    setState({ status: "loading" });
    const t = window.setTimeout(() => {
      fetchPromotionEstimate(sig, {
        ...(couponCode ? { couponCode } : {}),
        items: payload,
        ...(cep ? { cep } : {}),
      })
        .then((result) => {
          if (!alive) return;
          setState(result.ok ? { status: "ok", result } : { status: "rejected", result });
        })
        .catch((e) => alive && setState({ status: "error", message: errText(e) }));
    }, 250);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig]);

  const result = state.status === "ok" ? state.result : null;
  return {
    state,
    retry,
    /** Desconto total de mercadoria (automáticas + cupom), em centavos. */
    discountCents: result?.merchandiseDiscountCents ?? 0,
    merchandiseDiscountCents: result?.merchandiseDiscountCents ?? 0,
    automaticDiscountCents: result?.automaticDiscountCents ?? 0,
    automaticMerchandiseDiscountCents: result?.automaticMerchandiseDiscountCents ?? 0,
    couponDiscountCents: result?.couponDiscountCents ?? 0,
    shippingDiscountCents: result?.shippingDiscountCents ?? 0,
    totalDiscountCents: result?.totalDiscountCents ?? 0,
    couponCode,
  };
}

/** Nome semântico do uso sem cupom; mesmo hook/estimativa. */
export const usePromotionEstimate = useCouponEstimate;

/** Economia já embutida no preço legado (oldPrice real do catálogo). */
export function legacySavings(
  items: {
    qty: number;
    unitPrice: number;
    saleMode: string;
    variant?: { oldPrice?: number | undefined } | undefined;
    product: { oldPrice?: number | undefined };
  }[],
): number {
  let total = 0;
  for (const i of items) {
    if (i.saleMode === "weight") continue;
    const old = i.variant?.oldPrice ?? i.product.oldPrice;
    if (old && old > i.unitPrice) total += (old - i.unitPrice) * i.qty;
  }
  return Math.round(total * 100) / 100;
}

export function CouponField({ compact = false }: { compact?: boolean }) {
  const { couponCode, setCouponCode } = useCart();
  const { state, retry } = useCouponEstimate();
  const [draft, setDraft] = useState(couponCode ?? "");
  const lastCode = useRef(couponCode);
  useEffect(() => {
    if (lastCode.current !== couponCode) {
      lastCode.current = couponCode;
      setDraft(couponCode ?? "");
    }
  }, [couponCode]);

  const apply = () => {
    const code = draft.trim().toUpperCase();
    if (code) setCouponCode(code);
  };

  return (
    <div className={compact ? "" : "rounded-xl border border-border bg-card p-3"}>
      <label
        className="block text-xs font-medium text-foreground"
        htmlFor={compact ? "coupon-drawer" : "coupon-checkout"}
      >
        Cupom de desconto
      </label>
      <div className="mt-1 flex gap-2">
        <input
          id={compact ? "coupon-drawer" : "coupon-checkout"}
          value={draft}
          onChange={(e) => setDraft(e.target.value.toUpperCase())}
          onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), apply())}
          placeholder="Digite o código"
          maxLength={40}
          autoComplete="off"
          className="h-11 min-w-0 flex-1 rounded-md border border-input bg-background px-3 text-sm uppercase outline-none focus:border-primary"
        />
        <button
          type="button"
          onClick={apply}
          disabled={!draft.trim() || state.status === "loading"}
          className="min-h-11 rounded-md bg-primary px-4 text-sm font-semibold text-primary-foreground disabled:opacity-50"
        >
          {state.status === "loading" ? "Validando…" : "Aplicar"}
        </button>
        {couponCode && (
          <button
            type="button"
            onClick={() => setCouponCode(null)}
            className="min-h-11 rounded-md border border-border px-3 text-sm hover:bg-muted"
          >
            Remover
          </button>
        )}
      </div>
      <div aria-live="polite">
        {state.status === "loading" && (
          <p className="mt-1.5 text-xs text-muted-foreground">
            {couponCode ? "Validando o cupom no servidor…" : "Calculando promoções automáticas…"}
          </p>
        )}
        {state.status === "ok" && couponCode && (
          <p className="mt-1.5 text-xs text-foreground">
            Cupom <strong>{couponCode}</strong> aceito. Economia do cupom estimada de{" "}
            <strong>{formatBRL(state.result.couponDiscountCents / 100)}</strong>
            {state.result.automaticDiscountCents > 0 &&
              `, além de ${formatBRL(state.result.automaticDiscountCents / 100)} em promoção automática`}{" "}
            — confirmada no fechamento do pedido.
          </p>
        )}
        {state.status === "ok" && !couponCode && state.result.automaticDiscountCents > 0 && (
          <p className="mt-1.5 text-xs text-foreground">
            Promoção automática aplicada
            {state.result.applied.length > 0 &&
              ` (${state.result.applied.map((a) => a.name).join(", ")})`}
            . Economia estimada de{" "}
            <strong>{formatBRL(state.result.automaticDiscountCents / 100)}</strong> — confirmada no
            fechamento do pedido.
          </p>
        )}
        {state.status === "rejected" && (
          <p role="alert" className="mt-1.5 text-xs text-destructive">
            {state.result.rejectedMessage ?? rejectedReasonLabel(state.result.rejectedReason)} O
            pedido pode ser finalizado sem o cupom.
          </p>
        )}
        {state.status === "error" && (
          <p role="alert" className="mt-1.5 text-xs text-destructive">
            Não foi possível calcular as promoções agora ({state.message}). Nenhum desconto foi
            aplicado nesta estimativa; você pode tentar de novo.{" "}
            <button type="button" onClick={retry} className="font-semibold underline">
              Tentar de novo
            </button>
          </p>
        )}
      </div>
    </div>
  );
}

/** Condições/validade das promoções ativas (sem contador nem escassez). */
export function PromotionConditions({
  product,
  className = "",
}: {
  product?: {
    id: string;
    category: string;
    brand?: string | undefined;
    subcategory?: string | undefined;
  };
  className?: string;
}) {
  const { promotions } = useActivePromotions();
  const list = product ? promotions.filter((p) => promotionAppliesTo(p, product)) : promotions;
  if (!list.length) return null;
  return (
    <ul className={`space-y-1.5 ${className}`} aria-label="Promoções ativas e condições">
      {list.slice(0, product ? 3 : 6).map((p) => (
        <li key={p.id} className="rounded-lg bg-accent px-2.5 py-2 text-xs text-accent-foreground">
          <strong>{p.bannerTitle ?? p.name}</strong> — {describePromotion(p)}
          {conditionLabels(p).length > 0 && (
            <span className="block text-[11px] opacity-90">{conditionLabels(p).join(" · ")}</span>
          )}
          <span className="block text-[11px] opacity-90">
            Desconto confirmado no fechamento do pedido.
          </span>
        </li>
      ))}
    </ul>
  );
}
