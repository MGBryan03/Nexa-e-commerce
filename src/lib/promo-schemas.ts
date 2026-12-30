import { z } from "zod";

/**
 * Fase 22 — promoções e cupons: validação das entradas (servidor + painel).
 *
 * Contrato (docs/FASE22-PROMOCOES-CUPONS.md, migration 0013):
 * - dinheiro SEMPRE em centavos inteiros (`*_cents`); percentual é
 *   `percent_bps` em basis points (1000 = 10%, 10000 = 100%), como no
 *   motor puro promo-core.ts — validateCoupon e a RPC calculam igual;
 * - janela starts_at/ends_at é instante absoluto (timestamptz); `timezone`
 *   (IANA, padrão America/Sao_Paulo) interpreta a janela diária de `flash`
 *   (active_weekdays + start_time/end_time locais) e a exibição no painel;
 * - cupom é normalizado para MAIÚSCULAS sem espaços; promoção com
 *   coupon_code só aplica via cupom (nunca aparece na leitura pública);
 * - o navegador NUNCA informa preço: validateCoupon/placeOrder só aceitam
 *   productId/variantId/quantity/estimatedGrams — campo de preço é erro
 *   (.strict()), o servidor busca o produto no banco e recalcula.
 *
 * Os esquemas são .strict() (mesmo padrão de integration-schemas.ts):
 * campo desconhecido é erro, nunca descartado em silêncio — aqui um campo
 * ignorado poderia ser um desconto que o operador achou que salvou.
 */

export const PROMO_MIGRATION_MESSAGE =
  "O módulo de promoções e cupons requer a migration 0013 (ainda não aplicada neste ambiente).";

export const COUPON_UNAVAILABLE_MESSAGE =
  "Cupom indisponível: o módulo de promoções ainda não foi ativado nesta loja. Remova o cupom para concluir o pedido ou tente mais tarde.";

export const PROMOTION_TYPES = [
  "percent",
  "fixed",
  "promo_price",
  "buy_x_pay_y",
  "progressive_qty",
  "combo",
  "department",
  "brand",
  "flash",
  "first_purchase",
  "customer_coupon",
  "free_shipping",
  "min_order",
] as const;
export type PromotionType = (typeof PROMOTION_TYPES)[number];

export const PROMOTION_STATUSES = ["draft", "active", "paused", "ended"] as const;
export type PromotionStatus = (typeof PROMOTION_STATUSES)[number];

export const PROMOTION_TARGET_TYPES = ["product", "category", "department", "brand"] as const;
export type PromotionTargetType = (typeof PROMOTION_TARGET_TYPES)[number];

export const DEFAULT_PROMO_TIMEZONE = "America/Sao_Paulo";

const uuid = z.string().uuid("Identificador inválido.");
const storeId = z.string().uuid("Loja inválida.").nullable().optional();
const cents = z.number().int("Valor deve ser em centavos inteiros.").min(0).max(100_000_000);
const positiveCents = cents.min(1, "Valor deve ser maior que zero (centavos).");
const percentBps = z
  .number()
  .int("Percentual deve ser em basis points inteiros (1000 = 10%).")
  .min(1, "Percentual deve ser maior que zero.")
  .max(10_000, "Percentual não pode passar de 100% (10000 bps).");
const isoDateTime = z
  .string()
  .trim()
  .refine((v) => !Number.isNaN(Date.parse(v)), "Data/hora inválida (use ISO 8601).");
const timeOfDay = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/, "Horário inválido (HH:MM).");

export const promoTimezoneSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((v) => {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: v });
      return true;
    } catch {
      return false;
    }
  }, "Timezone inválido (use um nome IANA, ex.: America/Sao_Paulo).");

/** Cupom normalizado: maiúsculas, sem espaços nas pontas. */
export function normalizeCouponCode(value: string | null | undefined): string | null {
  if (value == null) return null;
  const normalized = value.trim().toUpperCase();
  return normalized === "" ? null : normalized;
}

export const couponCodeSchema = z
  .string()
  .trim()
  .min(3, "Cupom deve ter ao menos 3 caracteres.")
  .max(40, "Cupom deve ter no máximo 40 caracteres.")
  .transform((v) => v.toUpperCase())
  .refine(
    (v) => /^[A-Z0-9][A-Z0-9_-]*$/.test(v),
    "Cupom só pode ter letras, números, hífen e sublinhado.",
  );

/** Faixa do progressivo: a partir de min_qty unidades elegíveis, percent_bps. */
export const progressiveTierSchema = z
  .object({
    min_qty: z.number().int().min(1).max(999),
    percent_bps: percentBps.optional(),
    /** Alias legado do painel: percentual 0–100, normalizado p/ bps. */
    percent: z.number().gt(0).max(100).optional(),
  })
  .strict()
  .transform((tier) => ({
    min_qty: tier.min_qty,
    percent_bps: tier.percent_bps ?? Math.round((tier.percent ?? 0) * 100),
  }))
  .refine((tier) => tier.percent_bps >= 1 && tier.percent_bps <= 10_000, {
    message: "Faixa do progressivo exige percent_bps (1000 = 10%).",
  });
export type ProgressiveTier = z.infer<typeof progressiveTierSchema>;

/**
 * Regra complementar em jsonb (promotions.rule). Só o que não vira coluna:
 * hoje, as faixas do progressive_qty. Campo desconhecido é erro.
 */
export const promotionRuleSchema = z
  .object({
    tiers: z.array(progressiveTierSchema).min(1).max(20).optional(),
  })
  .strict()
  .default({});
export type PromotionRule = z.infer<typeof promotionRuleSchema>;

export const promotionTargetSchema = z
  .object({
    target_type: z.enum(PROMOTION_TARGET_TYPES),
    /** target_type=product: products.id. */
    product_id: z.string().trim().min(1).max(80).nullable().optional(),
    /** target_type=category: products.subcategory. */
    category_slug: z.string().trim().min(1).max(80).nullable().optional(),
    /** target_type=department: products.category_slug (departamento). */
    department_slug: z.string().trim().min(1).max(80).nullable().optional(),
    /** target_type=brand: products.brand (comparação sem caixa). */
    brand: z.string().trim().min(1).max(120).nullable().optional(),
  })
  .strict()
  .superRefine((t, ctx) => {
    const field = {
      product: "product_id",
      category: "category_slug",
      department: "department_slug",
      brand: "brand",
    }[t.target_type] as "product_id" | "category_slug" | "department_slug" | "brand";
    if (!t[field]) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [field],
        message: `Alvo do tipo ${t.target_type} exige ${field}.`,
      });
    }
    for (const other of ["product_id", "category_slug", "department_slug", "brand"] as const) {
      if (other !== field && t[other]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [other],
          message: `Alvo do tipo ${t.target_type} não aceita ${other}.`,
        });
      }
    }
  });
export type PromotionTargetInput = z.infer<typeof promotionTargetSchema>;

/** Tipos cujo desconto é percentual e/ou valor fixo sobre o elegível. */
const PERCENT_OR_FIXED: PromotionType[] = [
  "department",
  "brand",
  "first_purchase",
  "customer_coupon",
  "min_order",
];

export const savePromotionSchema = z
  .object({
    id: uuid.optional(),
    store_id: storeId,
    name: z.string().trim().min(2).max(120),
    description: z.string().trim().max(500).nullable().optional(),
    type: z.enum(PROMOTION_TYPES),
    status: z.enum(PROMOTION_STATUSES).default("draft"),
    coupon_code: couponCodeSchema.nullable().optional(),
    /** Cliente exclusivo (customer_coupon); profiles.id. */
    customer_id: uuid.nullable().optional(),
    percent_bps: percentBps.nullable().optional(),
    amount_cents: positiveCents.nullable().optional(),
    promo_price_cents: cents.nullable().optional(),
    combo_price_cents: cents.nullable().optional(),
    buy_qty: z.number().int().min(2).max(999).nullable().optional(),
    pay_qty: z.number().int().min(0).max(998).nullable().optional(),
    min_qty: z.number().int().min(1).max(999).nullable().optional(),
    min_subtotal_cents: positiveCents.nullable().optional(),
    max_qty: z.number().int().min(1).max(999_999).nullable().optional(),
    starts_at: isoDateTime.nullable().optional(),
    ends_at: isoDateTime.nullable().optional(),
    timezone: promoTimezoneSchema.default(DEFAULT_PROMO_TIMEZONE),
    /** Janela diária local (flash): 0=domingo … 6=sábado. */
    active_weekdays: z.array(z.number().int().min(0).max(6)).max(7).nullable().optional(),
    start_time: timeOfDay.nullable().optional(),
    end_time: timeOfDay.nullable().optional(),
    priority: z.number().int().min(-1000).max(1000).default(0),
    stackable: z.boolean().default(true),
    /** Grupo exclusivo: só a primeira aplicada do grupo vale (promo-core). */
    exclusive_group: z.string().trim().min(1).max(80).nullable().optional(),
    audience: z.enum(["all", "first_purchase", "specific_customer"]).default("all"),
    usage_limit_total: z.number().int().min(1).max(1_000_000).nullable().optional(),
    usage_limit_per_customer: z.number().int().min(1).max(10_000).nullable().optional(),
    rule: promotionRuleSchema,
    targets: z.array(promotionTargetSchema).max(500).default([]),
    // Aliases legados do painel (normalizados abaixo p/ o contrato do
    // promo-core; campo desconhecido continua sendo erro).
    discount_percent: z.number().gt(0).max(100).nullable().optional(),
    discount_cents: positiveCents.nullable().optional(),
    exclusive: z.boolean().optional(),
    first_purchase_only: z.boolean().optional(),
    max_discount_cents: positiveCents.nullable().optional(),
  })
  .strict()
  .transform((raw) => {
    const { discount_percent, discount_cents, exclusive, first_purchase_only, ...rest } = raw;
    return {
      ...rest,
      percent_bps:
        rest.percent_bps ?? (discount_percent != null ? Math.round(discount_percent * 100) : null),
      amount_cents: rest.amount_cents ?? discount_cents ?? null,
      combo_price_cents:
        rest.combo_price_cents ?? (rest.type === "combo" ? (rest.promo_price_cents ?? null) : null),
      exclusive_group: rest.exclusive_group ?? (exclusive ? "__exclusive__" : null),
      stackable: exclusive ? false : rest.stackable,
      audience:
        first_purchase_only && rest.type !== "customer_coupon"
          ? ("first_purchase" as const)
          : rest.audience,
    };
  })
  .superRefine((p, ctx) => {
    const issue = (path: string, message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });

    if (p.max_discount_cents != null) {
      issue(
        "max_discount_cents",
        "Teto de desconto (max_discount_cents) não é suportado pelo motor de promoções; use max_qty ou valor fixo.",
      );
    }
    if (p.starts_at && p.ends_at && Date.parse(p.ends_at) <= Date.parse(p.starts_at)) {
      issue("ends_at", "Fim da promoção deve ser depois do início.");
    }
    if ((p.start_time == null) !== (p.end_time == null)) {
      issue("end_time", "Janela diária exige horário inicial e final.");
    }
    // end_time <= start_time = janela que cruza a meia-noite (promo-core).

    if (PERCENT_OR_FIXED.includes(p.type)) {
      const hasDiscount = p.percent_bps != null || p.amount_cents != null;
      if (!hasDiscount) {
        issue(
          "percent_bps",
          "Informe o desconto: percentual (percent_bps) ou valor fixo (amount_cents).",
        );
      }
    }
    switch (p.type) {
      case "percent":
      case "flash":
        if (p.percent_bps == null)
          issue("percent_bps", "Percentual exige percent_bps (1000 = 10%).");
        break;
      case "fixed":
        if (p.amount_cents == null) issue("amount_cents", "Desconto fixo exige amount_cents.");
        break;
      case "promo_price":
        if (p.promo_price_cents == null)
          issue("promo_price_cents", "Preço promocional exige promo_price_cents.");
        if (!p.targets.some((t) => t.target_type === "product"))
          issue("targets", "Preço promocional exige ao menos um produto alvo.");
        break;
      case "buy_x_pay_y":
        if (p.buy_qty == null) issue("buy_qty", "Leve X pague Y exige buy_qty.");
        if (p.pay_qty == null) issue("pay_qty", "Leve X pague Y exige pay_qty.");
        if (p.buy_qty != null && p.pay_qty != null && p.pay_qty >= p.buy_qty)
          issue("pay_qty", "pay_qty deve ser menor que buy_qty.");
        break;
      case "progressive_qty": {
        const tiers = p.rule.tiers ?? [];
        if (!tiers.length)
          issue("rule", "Progressivo exige faixas (rule.tiers com min_qty e percent_bps).");
        const seen = new Set<number>();
        for (const tier of tiers) {
          if (seen.has(tier.min_qty))
            issue("rule", "Faixas do progressivo não podem repetir min_qty.");
          seen.add(tier.min_qty);
        }
        break;
      }
      case "combo":
        if (p.targets.filter((t) => t.target_type === "product").length < 2)
          issue("targets", "Combo exige ao menos dois produtos alvo.");
        if (p.combo_price_cents == null)
          issue("combo_price_cents", "Combo exige combo_price_cents (preço do conjunto).");
        break;
      case "department":
        if (!p.targets.some((t) => t.target_type === "department"))
          issue("targets", "Promoção de departamento exige alvo department.");
        break;
      case "brand":
        if (!p.targets.some((t) => t.target_type === "brand"))
          issue("targets", "Promoção de marca exige alvo brand.");
        break;
      case "customer_coupon":
        if (!p.coupon_code) issue("coupon_code", "Cupom de cliente exige coupon_code.");
        if (!p.customer_id) issue("customer_id", "Cupom de cliente exige customer_id.");
        break;
      case "min_order":
        if (p.min_subtotal_cents == null)
          issue("min_subtotal_cents", "Pedido mínimo exige min_subtotal_cents.");
        break;
      case "free_shipping":
        // Sem percent_bps/amount_cents zera o frete; com um deles, abate
        // percentual ou valor do frete (promo-core). Os dois juntos: erro.
        if (p.percent_bps != null && p.amount_cents != null)
          issue("amount_cents", "Frete grátis aceita percentual OU valor, não os dois.");
        break;
      default:
        break;
    }
    if (
      p.customer_id != null &&
      p.type !== "customer_coupon" &&
      p.audience !== "specific_customer"
    ) {
      issue("customer_id", "customer_id só vale para cupom de cliente ou audiência específica.");
    }
    if (p.audience === "specific_customer" && p.customer_id == null) {
      issue("customer_id", "Audiência específica exige customer_id.");
    }
    if (p.type === "customer_coupon" && p.audience === "first_purchase") {
      issue("audience", "Cupom de cliente não combina com audiência de primeira compra.");
    }
    // Escopo do promo-core: department/brand são valores únicos (alvos
    // product/category podem ser vários; tipos diferentes se intersectam).
    if (p.targets.filter((t) => t.target_type === "department").length > 1)
      issue("targets", "No máximo um alvo department por promoção.");
    if (p.targets.filter((t) => t.target_type === "brand").length > 1)
      issue("targets", "No máximo um alvo brand por promoção.");
  });
export type SavePromotionInput = z.input<typeof savePromotionSchema>;
export type SavePromotionData = z.output<typeof savePromotionSchema>;

const bannerShowcaseBase = {
  id: uuid.optional(),
  store_id: storeId,
  promotion_id: uuid.nullable().optional(),
  campaign: z.string().trim().min(2).max(80),
  title: z.string().trim().min(2).max(160),
  subtitle: z.string().trim().max(300).nullable().optional(),
  /** URL https da imagem (ex.: arquivo da Central de Mídia, Fase 18). */
  image_url: z
    .string()
    .trim()
    .max(1000)
    .regex(/^https:\/\//, "Imagem deve ser uma URL https.")
    .nullable()
    .optional(),
  /** media_assets.id (Fase 18), quando a imagem veio da Central de Mídia. */
  image_media_id: uuid.nullable().optional(),
  link_url: z
    .string()
    .trim()
    .max(1000)
    .refine(
      (v) => (v.startsWith("/") && !v.startsWith("//")) || v.startsWith("https://"),
      "Link deve ser caminho interno ou https://",
    )
    .nullable()
    .optional(),
  sort_order: z.number().int().min(0).max(100_000).default(0),
  active: z.boolean().default(true),
  starts_at: isoDateTime.nullable().optional(),
  ends_at: isoDateTime.nullable().optional(),
  timezone: promoTimezoneSchema.default(DEFAULT_PROMO_TIMEZONE),
};

function windowRefine(
  v: { starts_at?: string | null | undefined; ends_at?: string | null | undefined },
  ctx: z.RefinementCtx,
) {
  if (v.starts_at && v.ends_at && Date.parse(v.ends_at) <= Date.parse(v.starts_at)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["ends_at"],
      message: "Fim da janela deve ser depois do início.",
    });
  }
}

export const savePromotionBannerSchema = z
  .object({ ...bannerShowcaseBase })
  .strict()
  .superRefine(windowRefine);
export type SavePromotionBannerInput = z.input<typeof savePromotionBannerSchema>;

export const savePromotionShowcaseSchema = z
  .object({
    ...bannerShowcaseBase,
    layout: z.enum(["grid", "carousel", "hero"]).default("grid"),
  })
  .strict()
  .superRefine(windowRefine);
export type SavePromotionShowcaseInput = z.input<typeof savePromotionShowcaseSchema>;

/** Item do carrinho p/ validar cupom: sem preço, o servidor busca no banco. */
export const promoCartItemSchema = z
  .object({
    productId: z.string().trim().min(1).max(80),
    variantId: z.string().trim().min(1).max(80).optional(),
    quantity: z.number().int().min(1).max(999),
    estimatedGrams: z.number().int().min(1).max(1_000_000).optional(),
  })
  .strict();
export type PromoCartItemInput = z.infer<typeof promoCartItemSchema>;

export const getActivePromotionsSchema = z.object({ store_id: storeId }).strict().default({});
export type GetActivePromotionsInput = z.input<typeof getActivePromotionsSchema>;

export const validateCouponSchema = z
  .object({
    /** Ausente/nulo = estimar só promoções automáticas, sem cupom. */
    couponCode: couponCodeSchema.nullable().optional(),
    items: z.array(promoCartItemSchema).min(1).max(200),
    store_id: storeId,
    /** CEP p/ o servidor calcular o frete (free_shipping); nunca o valor. */
    cep: z
      .string()
      .trim()
      .regex(/^\d{5}-?\d{3}$/, "CEP inválido.")
      .optional(),
    /** Telefone identifica o cliente convidado p/ limite/primeira compra. */
    customerPhone: z.string().trim().max(30).optional(),
  })
  .strict();
export type ValidateCouponInput = z.input<typeof validateCouponSchema>;
/** Mesmo contrato, nome do uso sem cupom (promoção automática). */
export const estimatePromotionsSchema = validateCouponSchema;
export type EstimatePromotionsInput = ValidateCouponInput;

export const listPromotionsSchema = z
  .object({
    store_id: storeId,
    status: z.enum(PROMOTION_STATUSES).optional(),
    type: z.enum(PROMOTION_TYPES).optional(),
    limit: z.number().int().min(1).max(500).default(200),
    offset: z.number().int().min(0).max(100_000).default(0),
  })
  .strict()
  .default({});
export type ListPromotionsInput = z.input<typeof listPromotionsSchema>;

export const promotionIdSchema = z.object({ id: uuid }).strict();
export type PromotionIdInput = z.infer<typeof promotionIdSchema>;

export const setPromotionStatusSchema = z
  .object({ id: uuid, status: z.enum(PROMOTION_STATUSES) })
  .strict();
export type SetPromotionStatusInput = z.infer<typeof setPromotionStatusSchema>;

export const listPromotionMediaSchema = z
  .object({ store_id: storeId, campaign: z.string().trim().min(1).max(80).optional() })
  .strict()
  .default({});
export type ListPromotionMediaInput = z.input<typeof listPromotionMediaSchema>;

/** Migration 0013 ausente? (tabela/função inexistente ou cache do PostgREST) */
export function isMissingPromoMigrationError(
  error: { code?: string; message?: string } | null | undefined,
): boolean {
  if (!error) return false;
  if (["42P01", "42883", "PGRST202", "PGRST205"].includes(error.code ?? "")) return true;
  const message = (error.message ?? "").toLowerCase();
  return (
    message.includes("does not exist") ||
    message.includes("could not find the table") ||
    message.includes("could not find the function") ||
    message.includes("schema cache")
  );
}

export const COUPON_ERROR_MESSAGES: Record<string, string> = {
  not_found: "Cupom não encontrado.",
  inactive: "Cupom inativo.",
  not_started: "Este cupom ainda não começou a valer.",
  expired: "Este cupom expirou.",
  usage_limit: "Este cupom atingiu o limite de usos.",
  customer_limit: "Você já usou este cupom o máximo de vezes permitido.",
  first_purchase_only: "Este cupom vale só na primeira compra.",
  customer_mismatch: "Este cupom é exclusivo de outro cliente.",
  min_order: "O pedido não atingiu o valor mínimo deste cupom.",
  not_applicable: "Este cupom não se aplica aos itens do carrinho.",
  exclusive_conflict: "Este cupom não pode ser combinado com outra promoção ativa.",
  coupon_unavailable: COUPON_UNAVAILABLE_MESSAGE,
};

/**
 * Extrai o motivo de `invalid_coupon:<motivo>` lançado pela RPC
 * place_order_promo (migration 0013). Null se não for erro de cupom.
 */
export function couponErrorReason(
  error: { code?: string; message?: string } | null | undefined,
): string | null {
  const message = error?.message ?? "";
  const match = /invalid_coupon:([a-z_]+)/.exec(message);
  if (match) return match[1] ?? "not_found";
  if (message.includes("invalid_coupon")) return "not_found";
  return null;
}

export function couponErrorMessage(reason: string): string {
  return COUPON_ERROR_MESSAGES[reason] ?? "Cupom inválido.";
}
