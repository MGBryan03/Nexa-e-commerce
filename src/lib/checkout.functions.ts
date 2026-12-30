import { redactForLog } from "@/lib/security-core";
import { createServerFn } from "@tanstack/react-start";
import { getRequestHeader } from "@tanstack/react-start/server";
import { z } from "zod";
import { cepDigits, isCepValid } from "@/lib/delivery";
import { couponCodeSchema, normalizeCouponCode } from "@/lib/promo-schemas";
import type { CheckoutPaymentMethod, PaymentMethodConfigRow } from "@/lib/payment-checkout";
import { isStoreScopedRow, resolveSingleStoreId, storeScopeOr } from "@/lib/store-resolver";
import { quoteDeliveryRule } from "@/lib/ops-operation-core";

/**
 * Fase 23 — checkout profissional (servidor), unidade B.
 *
 * Contrato de banco: migration 0014 (drizzle/migrations/
 * 0014_fase23_checkout_profissional.sql, ainda NÃO aplicada; aplicar
 * depois da 0013). Ela traz fulfillment delivery/pickup, instruções,
 * preferência de substituição, token de visitante (só SHA-256 gravado),
 * fingerprint do checkout, carrinhos abandonados com consentimento,
 * antiabuso (checkout_attempts, só hashes) e as RPCs
 * place_order_checkout / guest_order_lookup / abandoned_cart_* /
 * checkout_rate_limit — todas service_role. Os tipos gerados ainda não
 * conhecem essas colunas/tabelas: acesso por tipos locais com cast
 * controlado (LooseDb), como em promo.functions.ts; por isso
 * src/integrations/supabase/types.ts não foi editado à mão.
 *
 * Honestidade de estado sem a 0014: quoteCheckout e lookupCepServer
 * funcionam (só leem catálogo/configuração e o ViaCEP), mas rate limit
 * persistente, token de visitante, carrinho abandonado e retirada NÃO
 * existem — as funções devolvem erro claro de indisponível e o
 * placeOrder (orders.functions.ts) cai no fluxo legado de entrega,
 * nunca simulando retirada/token/desconto.
 *
 * Preço nunca vem do navegador como verdade: expectedUnitPriceCents é
 * só o preço que o cliente VIU; o servidor recalcula do banco
 * (recalculateCheckoutPrices, mesma fórmula do place_order) e, se
 * mudou, o placeOrder recusa com price_changed até o cliente confirmar
 * (confirmChanges). Desconto de promoção/cupom não é estimado aqui:
 * quem calcula é place_order_promo na transação do pedido — o quote
 * devolve discountCents: null com a nota, sem inventar número.
 */

export const CHECKOUT_MIGRATION_MESSAGE =
  "O checkout profissional requer a migration 0014 (ainda não aplicada neste ambiente).";
export const PICKUP_UNAVAILABLE_MESSAGE =
  "Retirada na loja ainda não foi ativada nesta loja. Escolha entrega para concluir o pedido.";
export const PRICE_CHANGED_MESSAGE =
  "O preço de um ou mais itens mudou desde que você montou o carrinho. Confira os novos preços para continuar.";
export const RATE_LIMITED_MESSAGE =
  "Muitas tentativas em pouco tempo. Aguarde um instante e tente de novo.";

export const FULFILLMENT_TYPES = ["delivery", "pickup"] as const;
export type FulfillmentType = (typeof FULFILLMENT_TYPES)[number];

export const SUBSTITUTION_PREFERENCES = ["contact_me", "replace_similar", "remove_item"] as const;
export type SubstitutionPreference = (typeof SUBSTITUTION_PREFERENCES)[number];

export const fulfillmentTypeSchema = z.enum(FULFILLMENT_TYPES);
export const substitutionPreferenceSchema = z.enum(SUBSTITUTION_PREFERENCES);

/**
 * Linha do checkout. expectedUnitPriceCents é o preço unitário que o
 * cliente viu (centavos, por pacote no peso) — serve só p/ detectar
 * mudança; o preço cobrado é sempre o recalculado do banco.
 */
export const checkoutItemSchema = z
  .object({
    productId: z.string().min(1).max(80),
    quantity: z.number().int().min(1).max(999),
    variantId: z.string().min(1).max(80).optional(),
    estimatedGrams: z.number().int().min(1).max(1_000_000).optional(),
    /**
     * Confirmação explícita do cliente para item com estoque desconhecido
     * (`stock IS NULL`) quando a política do banco é `confirm`. Sem ela o
     * banco recusa; com ela, a loja ainda confere a disponibilidade.
     */
    unknownStockConfirmed: z.boolean().optional(),
    expectedUnitPriceCents: z.number().int().min(0).max(100_000_000).optional(),
  })
  .strip();
export type CheckoutItemInput = z.input<typeof checkoutItemSchema>;

const checkoutItemsSchema = z.array(checkoutItemSchema).min(1).max(200);

export const quoteCheckoutSchema = z
  .object({
    items: checkoutItemsSchema,
    fulfillmentType: fulfillmentTypeSchema.default("delivery"),
    cep: z.string().trim().max(10).nullable().optional(),
    couponCode: couponCodeSchema.nullable().optional(),
  })
  .strip();
export type QuoteCheckoutInput = z.input<typeof quoteCheckoutSchema>;

export const lookupCepSchema = z.object({ cep: z.string().trim().min(8).max(10) }).strip();
export type LookupCepInput = z.input<typeof lookupCepSchema>;

export const guestOrderLookupSchema = z
  .object({ token: z.string().trim().min(20).max(200) })
  .strip();
export type GuestOrderLookupInput = z.input<typeof guestOrderLookupSchema>;

export const saveAbandonedCartSchema = z
  .object({
    /** Identificador da sessão do navegador; só o SHA-256 é gravado. */
    sessionId: z.string().trim().min(16).max(128),
    customerName: z.string().trim().min(2).max(120).nullable().optional(),
    customerPhone: z.string().trim().max(30).nullable().optional(),
    customerEmail: z.string().trim().email().max(254).nullable().optional(),
    /** Sem consentimento, telefone/e-mail são descartados no servidor. */
    consent: z.boolean().default(false),
    items: checkoutItemsSchema,
    fulfillmentType: fulfillmentTypeSchema.default("delivery"),
  })
  .strip();
export type SaveAbandonedCartInput = z.input<typeof saveAbandonedCartSchema>;

export const recoverAbandonedCartSchema = z
  .object({ token: z.string().trim().min(20).max(200) })
  .strip();
export type RecoverAbandonedCartInput = z.input<typeof recoverAbandonedCartSchema>;

// ---------------------------------------------------------------------------
// Puros (testados em checkout-server.test.ts)
// ---------------------------------------------------------------------------

/** CEP normalizado p/ 8 dígitos, ou null se inválido (inclui repetido). */
export function normalizeCep(cep: string | null | undefined): string | null {
  if (!cep || !isCepValid(cep)) return null;
  return cepDigits(cep);
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Token opaco de 32 bytes em base64url (visitante/recuperação). */
export function generateOpaqueToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Só o hash vai ao banco; o token em claro é devolvido uma única vez. */
export const hashOpaqueToken = (token: string): Promise<string> =>
  sha256Hex(`nexxa-checkout-token:${token}`);

export interface CheckoutFingerprintInput {
  customerPhone: string;
  fulfillmentType: FulfillmentType;
  deliveryDate: string;
  deliverySlot: string;
  couponCode?: string | null;
  paymentMethod?: string | null;
  items: Pick<
    CheckoutItemInput,
    "productId" | "quantity" | "variantId" | "estimatedGrams" | "unknownStockConfirmed"
  >[];
}

/**
 * Fingerprint do conteúdo do checkout (sem PII em claro): mesma chave de
 * idempotência + fingerprint diferente = conflito, não pedido novo.
 * Ordem das linhas não importa; nome/endereço/notas ficam fora (corrigir
 * um typo no retry não é outro pedido).
 */
export async function checkoutFingerprint(input: CheckoutFingerprintInput): Promise<string> {
  const items = input.items
    .map((i) =>
      [
        i.productId,
        i.variantId ?? "",
        i.estimatedGrams ?? 0,
        i.quantity,
        i.unknownStockConfirmed ? "unknown-stock-confirmed" : "",
      ].join(":"),
    )
    .sort();
  return sha256Hex(
    JSON.stringify([
      input.customerPhone.replace(/\D/g, ""),
      input.fulfillmentType,
      input.deliveryDate,
      input.deliverySlot,
      normalizeCouponCode(input.couponCode) ?? "",
      input.paymentMethod ?? "",
      items,
    ]),
  );
}

export interface ProductPriceFields {
  price: number;
  sale_mode: string;
  price_per_kg: number | null;
  default_grams: number | null;
  min_increment_grams?: number | null;
}

/**
 * Preço unitário atual em centavos, mesma fórmula do place_order:
 * peso = round(price_per_kg * gramas / 1000, 2) reais por pacote;
 * variação tem preço próprio; senão o preço do produto.
 * null = linha não precificável (peso inválido/sem preço por kg).
 */
export function currentUnitPriceCents(
  product: ProductPriceFields,
  variantPrice: number | null,
  estimatedGrams: number | undefined,
): number | null {
  if (product.sale_mode === "weight") {
    const grams = estimatedGrams ?? product.default_grams;
    if (
      grams == null ||
      grams < 1 ||
      product.price_per_kg == null ||
      (product.min_increment_grams != null && grams % product.min_increment_grams !== 0)
    ) {
      return null;
    }
    return Math.round((Number(product.price_per_kg) * grams) / 10);
  }
  return Math.round(Number(variantPrice ?? product.price) * 100);
}

export interface PricedCheckoutLine {
  productId: string;
  variantId?: string;
  name: string;
  quantity: number;
  saleMode: string;
  estimatedGrams?: number;
  unitPriceCents: number;
  lineTotalCents: number;
  storeId: string | null;
}

export interface CheckoutProblem {
  product_id: string;
  variant_id?: string;
  reason: string;
  available?: number;
  expected_unit_price_cents?: number;
  current_unit_price_cents?: number;
}

/**
 * Linhas cujo preço atual difere do que o cliente viu. Sem
 * expectedUnitPriceCents não há o que comparar (cliente antigo): a
 * linha passa e o snapshot do pedido é a verdade.
 */
export function priceChangeProblems(
  items: CheckoutItemInput[],
  lines: PricedCheckoutLine[],
): CheckoutProblem[] {
  const problems: CheckoutProblem[] = [];
  items.forEach((item, index) => {
    const line = lines[index];
    if (!line || item.expectedUnitPriceCents == null) return;
    if (item.expectedUnitPriceCents !== line.unitPriceCents) {
      problems.push({
        product_id: item.productId,
        ...(item.variantId ? { variant_id: item.variantId } : {}),
        reason: "price_changed",
        expected_unit_price_cents: item.expectedUnitPriceCents,
        current_unit_price_cents: line.unitPriceCents,
      });
    }
  });
  return problems;
}

/** Totais do quote sem desconto inventado: desconto é do place_order_promo. */
export function computeQuoteTotals(
  lines: PricedCheckoutLine[],
  deliveryFeeCents: number | null,
): {
  subtotalCents: number;
  deliveryFeeCents: number | null;
  discountCents: null;
  totalBeforeDiscountCents: number | null;
} {
  const subtotalCents = lines.reduce((acc, l) => acc + l.lineTotalCents, 0);
  return {
    subtotalCents,
    deliveryFeeCents,
    discountCents: null,
    totalBeforeDiscountCents: deliveryFeeCents == null ? null : subtotalCents + deliveryFeeCents,
  };
}

export interface CepLookupResult {
  cep: string;
  street: string;
  district: string;
  city: string;
  state: string;
}

/** Resposta do ViaCEP -> resultado, ou null (erro/não encontrado/lixo). */
export function parseViaCepResponse(cep: string, json: unknown): CepLookupResult | null {
  if (!json || typeof json !== "object") return null;
  const j = json as Record<string, unknown>;
  if (j["erro"] === true || j["erro"] === "true") return null;
  const city = typeof j["localidade"] === "string" ? j["localidade"] : "";
  const state = typeof j["uf"] === "string" ? j["uf"] : "";
  if (!city || !/^[A-Z]{2}$/.test(state)) return null;
  return {
    cep,
    street: typeof j["logradouro"] === "string" ? j["logradouro"] : "",
    district: typeof j["bairro"] === "string" ? j["bairro"] : "",
    city,
    state,
  };
}

/** Erro de RPC/tabela/coluna ausente = migration 0014 ainda não aplicada. */
export function isMissingCheckoutMigrationError(
  error: { code?: string; message?: string } | null | undefined,
): boolean {
  if (!error) return false;
  if (["42P01", "42703", "42883", "PGRST202", "PGRST204", "PGRST205"].includes(error.code ?? "")) {
    return true;
  }
  const message = (error.message ?? "").toLowerCase();
  return (
    message.includes("does not exist") ||
    message.includes("could not find the table") ||
    message.includes("could not find the function") ||
    message.includes("schema cache")
  );
}

// ---------------------------------------------------------------------------
// Acesso ao banco (tipos locais; types.ts gerado ainda não conhece a 0014)
// ---------------------------------------------------------------------------

interface DbError {
  code?: string;
  message?: string;
}
interface LooseResult<T = unknown> {
  data: T | null;
  error: DbError | null;
}
interface LooseQuery<T = unknown> extends PromiseLike<LooseResult<T>> {
  select(columns?: string): LooseQuery<T>;
  eq(column: string, value: unknown): LooseQuery<T>;
  or(filter: string): LooseQuery<T>;
  in(column: string, values: unknown[]): LooseQuery<T>;
  order(column: string, options?: { ascending?: boolean }): LooseQuery<T>;
  limit(count: number): LooseQuery<T>;
  maybeSingle(): PromiseLike<LooseResult<T>>;
}
interface LooseDb {
  from<T = unknown>(table: string): LooseQuery<T>;
  rpc(fn: string, args?: Record<string, unknown>): PromiseLike<LooseResult>;
}
const loose = (db: unknown): LooseDb => db as LooseDb;

export interface CheckoutPaymentMethodsResult {
  ok: boolean;
  methods: CheckoutPaymentMethod[];
  message?: string;
}

/**
 * Configuração presencial atual do banco. Erro de leitura não vira lista
 * estática: devolve `ok=false` para a UI bloquear a escolha e o servidor
 * recusar método escolhido sem conseguir conferir.
 */
export async function loadPaymentMethodConfig(
  db: unknown,
  storeId?: string,
): Promise<{ rows: PaymentMethodConfigRow[]; error: DbError | null }> {
  // Escopo da loja única resolvida no servidor (eq-ou-NULL): depois do
  // backfill da 0035 as linhas têm store_id preenchido e NÃO podem sumir
  // do checkout; linha de outra loja nunca entra.
  const resolvedStoreId = storeId ?? (await resolveSingleStoreId(db).catch(() => null));
  if (!resolvedStoreId)
    return { rows: [], error: { code: "single_store_unavailable", message: "loja não resolvida" } };
  const { data, error } = await loose(db)
    .from<PaymentMethodConfigRow[]>("payment_methods_config")
    .select("store_id, method, channel, label, enabled, sort_order")
    .or(storeScopeOr(resolvedStoreId))
    .order("sort_order", { ascending: true })
    .limit(100);
  return { rows: data ?? [], error };
}

/** Cliente com conta: token verificado no servidor, nunca user_id do browser. */
export async function resolveCheckoutUserId(db: {
  auth: { getUser: (token: string) => Promise<{ data: { user: { id: string } | null } }> };
}): Promise<string | null> {
  const auth = getRequestHeader("authorization");
  if (!auth?.startsWith("Bearer ")) return null;
  const { data } = await db.auth.getUser(auth.slice(7));
  return data.user?.id ?? null;
}

/** Material da chave antiabuso: IP do proxy (só entra no hash, nunca gravado). */
export function requestIpMaterial(): string {
  // Fase 38: só o header da plataforma (Cloudflare) é confiável;
  // x-forwarded-for/x-real-ip são forjáveis fora dela e rotacionariam
  // a chave do rate limit. Sem ele, todos caem no balde "unknown"
  // (limite global, nunca bypass).
  return getRequestHeader("cf-connecting-ip") ?? "unknown";
}

export type CheckoutRateAction =
  "place_order" | "quote" | "cep_lookup" | "guest_lookup" | "abandoned_cart";

/**
 * Rate limit persistente (checkout_attempts via RPC). Sem a 0014 ou com
 * erro de infraestrutura, libera e marca migrationApplied=false — vender
 * não pode parar porque o antiabuso caiu; bloqueio só quando a RPC diz
 * allowed=false explicitamente.
 */
export async function checkCheckoutRateLimit(
  db: unknown,
  action: CheckoutRateAction,
  keyMaterial: string,
  limit: number,
  windowSeconds: number,
): Promise<{
  allowed: boolean;
  migrationApplied: boolean;
  retryAfterSeconds?: number;
}> {
  const attemptKeyHash = await sha256Hex(`nexxa-checkout-attempt:${action}:${keyMaterial}`);
  const { data, error } = await loose(db).rpc("checkout_rate_limit", {
    _attempt_key_hash: attemptKeyHash,
    _action: action,
    _limit: limit,
    _window_seconds: windowSeconds,
  });
  if (error || !data) {
    // Fase 38: fail-closed — migration 0014 aplicada e provada; erro do
    // antiabuso não libera pedido em massa.
    if (error) console.error("[checkout] rate limit", error.code, redactForLog(error.message));
    return { allowed: false, migrationApplied: false, retryAfterSeconds: 60 };
  }
  const r = data as Record<string, unknown>;
  return {
    allowed: r["allowed"] === true,
    migrationApplied: true,
    ...(typeof r["retry_after_seconds"] === "number"
      ? { retryAfterSeconds: r["retry_after_seconds"] }
      : {}),
  };
}

interface ProductRow extends ProductPriceFields {
  id: string;
  name: string;
  store_id: string | null;
  active: boolean;
}
interface VariantRow {
  id: string;
  product_id: string;
  price: number;
  status: string;
  store_id?: string | null;
}

/**
 * Recalcula o preço atual de cada linha a partir do banco (produto/
 * variação/peso), na mesma ordem dos itens. Linha indisponível ou peso
 * inválido vira problem (o place_order repetiria a mesma recusa na
 * transação); dbError separa "não consegui conferir" de "item inválido".
 */
export async function recalculateCheckoutPrices(
  db: unknown,
  items: CheckoutItemInput[],
  storeId?: string,
): Promise<{
  lines: PricedCheckoutLine[];
  problems: CheckoutProblem[];
  dbError: boolean;
}> {
  const resolvedStoreId = storeId ?? (await resolveSingleStoreId(db).catch(() => null));
  if (!resolvedStoreId) return { lines: [], problems: [], dbError: true };
  const productIds = [...new Set(items.map((i) => i.productId))];
  const { data: productRows, error: productsError } = await loose(db)
    .from<ProductRow[]>("products")
    .select(
      "id, name, price, store_id, sale_mode, price_per_kg, default_grams, min_increment_grams, active",
    )
    .in("id", productIds)
    .or(storeScopeOr(resolvedStoreId))
    .limit(500);
  if (productsError) {
    console.error("[checkout] products", productsError.code, redactForLog(productsError.message));
    return { lines: [], problems: [], dbError: true };
  }
  const products = new Map((productRows ?? []).map((p) => [p.id, p]));
  const variantIds = [
    ...new Set(items.map((i) => i.variantId).filter((v): v is string => Boolean(v))),
  ];
  const variants = new Map<string, VariantRow>();
  if (variantIds.length) {
    const { data: variantRows, error: variantsError } = await loose(db)
      .from<VariantRow[]>("product_variants")
      .select("id, product_id, price, status, store_id")
      .in("id", variantIds)
      .limit(500);
    if (variantsError) {
      console.error("[checkout] variants", variantsError.code, redactForLog(variantsError.message));
      return { lines: [], problems: [], dbError: true };
    }
    for (const v of variantRows ?? []) {
      if (v.status === "active" && isStoreScopedRow(v.store_id, resolvedStoreId))
        variants.set(v.id, v);
    }
  }

  const lines: PricedCheckoutLine[] = [];
  const problems: CheckoutProblem[] = [];
  for (const item of items) {
    const product = products.get(item.productId);
    if (!product || !product.active) {
      problems.push({ product_id: item.productId, reason: "unavailable" });
      continue;
    }
    let variantPrice: number | null = null;
    if (item.variantId) {
      const variant = variants.get(item.variantId);
      if (!variant || variant.product_id !== product.id) {
        problems.push({
          product_id: item.productId,
          variant_id: item.variantId,
          reason: "variant_unavailable",
        });
        continue;
      }
      variantPrice = Number(variant.price);
    }
    const unitPriceCents = currentUnitPriceCents(product, variantPrice, item.estimatedGrams);
    if (unitPriceCents == null) {
      problems.push({ product_id: item.productId, reason: "invalid_weight" });
      continue;
    }
    lines.push({
      productId: item.productId,
      ...(item.variantId ? { variantId: item.variantId } : {}),
      name: product.name,
      quantity: item.quantity,
      saleMode: product.sale_mode,
      ...(product.sale_mode === "weight" && (item.estimatedGrams ?? product.default_grams) != null
        ? { estimatedGrams: (item.estimatedGrams ?? product.default_grams) as number }
        : {}),
      unitPriceCents,
      lineTotalCents: unitPriceCents * item.quantity,
      storeId: product.store_id ?? resolvedStoreId,
    });
  }
  // lines só alinha com items (índice a índice) quando não há problems;
  // priceChangeProblems é chamado apenas nesse caso.
  return { lines, problems, dbError: false };
}

/** Frete pela mesma regra do place_order; null = não dá p/ cotar agora. */
async function quoteDeliveryFeeCents(
  db: unknown,
  cep: string,
  subtotalCents: number,
): Promise<{
  feeCents: number | null;
  outOfArea: boolean;
  minOrderCents: number | null;
  deliveryEnabled: boolean;
  pickupEnabled: boolean;
}> {
  const [{ data: settings }, { data: zones }] = await Promise.all([
    loose(db)
      .from<{
        min_order: number;
        delivery_fee: number;
        free_threshold: number | null;
        delivery_enabled?: boolean;
        pickup_enabled?: boolean;
      }>("delivery_settings")
      .select("*")
      .maybeSingle(),
    loose(db)
      .from<{ cep_start: string; cep_end: string; fee_override: number | null }[]>("delivery_zones")
      .select("cep_start, cep_end, fee_override")
      .eq("active", true)
      .limit(500),
  ]);
  // Mesma regra pura do simulador do admin e da estimativa de
  // promoções (ops-operation-core): sem segunda fórmula p/ divergir.
  const quote = quoteDeliveryRule({
    cep,
    subtotalCents,
    settings: settings
      ? {
          minOrderCents: Math.round(Number(settings.min_order) * 100),
          feeCents: Math.round(Number(settings.delivery_fee) * 100),
          freeThresholdCents:
            settings.free_threshold == null
              ? null
              : Math.round(Number(settings.free_threshold) * 100),
          deliveryEnabled: settings.delivery_enabled !== false,
          pickupEnabled: settings.pickup_enabled !== false,
          minLeadMinutes: 0,
          maxDaysAhead: 0,
        }
      : null,
    zones: (zones ?? []).map((z) => ({
      cepStart: z.cep_start,
      cepEnd: z.cep_end,
      feeOverrideCents: z.fee_override == null ? null : Math.round(Number(z.fee_override) * 100),
      active: true,
    })),
  });
  return {
    feeCents: quote.feeCents,
    outOfArea: Boolean(settings) && !quote.served,
    minOrderCents: quote.minOrderCents,
    deliveryEnabled: quote.deliveryEnabled,
    pickupEnabled: quote.pickupEnabled,
  };
}

// ---------------------------------------------------------------------------
// quoteCheckout: subtotal/frete recalculados no servidor, sem desconto
// inventado (promoção/cupom só na transação do pedido).
// ---------------------------------------------------------------------------

export type QuoteCheckoutResult =
  | {
      ok: true;
      fulfillmentType: FulfillmentType;
      lines: Omit<PricedCheckoutLine, "storeId">[];
      subtotalCents: number;
      /** 0 na retirada; null quando falta CEP p/ cotar a entrega. */
      deliveryFeeCents: number | null;
      /** Sempre null: desconto real só existe no pedido (place_order_promo). */
      discountCents: null;
      discountNote: "promotions_applied_at_place_order" | "coupon_validated_at_place_order";
      totalBeforeDiscountCents: number | null;
      minOrderCents: number | null;
      belowMinimum: boolean;
      /** Linhas que mudaram de preço vs. expectedUnitPriceCents. */
      priceChanges: CheckoutProblem[];
      couponCode: string | null;
    }
  | {
      ok: false;
      error: "items" | "invalid_cep" | "out_of_area" | "rate_limited" | "unavailable";
      message?: string;
      problems?: CheckoutProblem[];
    };

export const quoteCheckout = createServerFn({ method: "POST" })
  .inputValidator((data: QuoteCheckoutInput) => quoteCheckoutSchema.parse(data))
  .handler(async ({ data }): Promise<QuoteCheckoutResult> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const rate = await checkCheckoutRateLimit(supabaseAdmin, "quote", requestIpMaterial(), 60, 600);
    if (!rate.allowed) {
      return { ok: false, error: "rate_limited", message: RATE_LIMITED_MESSAGE };
    }
    const { lines, problems, dbError } = await recalculateCheckoutPrices(supabaseAdmin, data.items);
    if (dbError) return { ok: false, error: "unavailable" };
    if (problems.length) return { ok: false, error: "items", problems };

    const subtotalCents = lines.reduce((acc, l) => acc + l.lineTotalCents, 0);
    let deliveryFeeCents: number | null = null;
    let minOrderCents: number | null = null;
    if (data.fulfillmentType === "pickup") {
      deliveryFeeCents = 0;
      const settings = await quoteDeliveryFeeCents(supabaseAdmin, "00000000", subtotalCents);
      if (!settings.pickupEnabled)
        return { ok: false, error: "unavailable", message: "Retirada indisponível no momento." };
      minOrderCents = settings.minOrderCents;
    } else if (data.cep != null && data.cep !== "") {
      const cep = normalizeCep(data.cep);
      if (!cep) return { ok: false, error: "invalid_cep" };
      const quoted = await quoteDeliveryFeeCents(supabaseAdmin, cep, subtotalCents);
      if (!quoted.deliveryEnabled)
        return { ok: false, error: "unavailable", message: "Entrega indisponível no momento." };
      if (quoted.outOfArea) return { ok: false, error: "out_of_area" };
      deliveryFeeCents = quoted.feeCents;
      minOrderCents = quoted.minOrderCents;
    }
    const totals = computeQuoteTotals(lines, deliveryFeeCents);
    const couponCode = normalizeCouponCode(data.couponCode);
    return {
      ok: true,
      fulfillmentType: data.fulfillmentType,
      lines: lines.map(({ storeId: _storeId, ...line }) => line),
      subtotalCents: totals.subtotalCents,
      deliveryFeeCents: totals.deliveryFeeCents,
      discountCents: null,
      discountNote: couponCode
        ? "coupon_validated_at_place_order"
        : "promotions_applied_at_place_order",
      totalBeforeDiscountCents: totals.totalBeforeDiscountCents,
      minOrderCents,
      belowMinimum: minOrderCents != null && subtotalCents < minOrderCents,
      priceChanges: priceChangeProblems(data.items, lines),
      couponCode,
    };
  });

// ---------------------------------------------------------------------------
// lookupCepServer: ViaCEP (sem chave) com timeout, cache e validação.
// ---------------------------------------------------------------------------

const cepCache = new Map<string, { at: number; result: CepLookupResult }>();
const CEP_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CEP_CACHE_MAX = 500;

export type LookupCepResult =
  | ({ ok: true } & CepLookupResult)
  | {
      ok: false;
      error: "invalid_cep" | "not_found" | "rate_limited" | "unavailable";
      message?: string;
    };

export const lookupCepServer = createServerFn({ method: "POST" })
  .inputValidator((data: LookupCepInput) => lookupCepSchema.parse(data))
  .handler(async ({ data }): Promise<LookupCepResult> => {
    const cep = normalizeCep(data.cep);
    if (!cep) return { ok: false, error: "invalid_cep" };
    const cached = cepCache.get(cep);
    if (cached && Date.now() - cached.at < CEP_CACHE_TTL_MS) {
      return { ok: true, ...cached.result };
    }
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const rate = await checkCheckoutRateLimit(
      supabaseAdmin,
      "cep_lookup",
      requestIpMaterial(),
      30,
      600,
    );
    if (!rate.allowed) {
      return { ok: false, error: "rate_limited", message: RATE_LIMITED_MESSAGE };
    }
    try {
      const response = await fetch(`https://viacep.com.br/ws/${cep}/json/`, {
        signal: AbortSignal.timeout(3000),
        headers: { accept: "application/json" },
      });
      if (!response.ok) return { ok: false, error: "unavailable" };
      const result = parseViaCepResponse(cep, await response.json());
      if (!result) return { ok: false, error: "not_found" };
      if (cepCache.size >= CEP_CACHE_MAX) cepCache.clear();
      cepCache.set(cep, { at: Date.now(), result });
      return { ok: true, ...result };
    } catch {
      return { ok: false, error: "unavailable" };
    }
  });

// ---------------------------------------------------------------------------
// guestOrderLookup: acompanhamento do visitante pelo token (hash na RPC).
// ---------------------------------------------------------------------------

export type GuestOrderLookupResult =
  | {
      ok: true;
      order: {
        id: string;
        orderNumber: string;
        status: string;
        customerName: string;
        fulfillmentType: FulfillmentType;
        deliveryDate: string;
        deliverySlot: string;
        deliveryInstructions: string | null;
        substitutionPreference: SubstitutionPreference;
        paymentMethod: string | null;
        subtotal: number;
        deliveryFee: number;
        discount: number;
        total: number;
        notes: string | null;
        createdAt: string;
        items: {
          productId: string;
          name: string;
          variantName: string | null;
          quantity: number;
          unitPrice: number;
          subtotal: number;
          saleMode: string;
          estimatedGrams: number | null;
        }[];
      };
    }
  | {
      ok: false;
      error: "not_found" | "rate_limited" | "guest_lookup_unavailable";
      message?: string;
    };

export const guestOrderLookup = createServerFn({ method: "POST" })
  .inputValidator((data: GuestOrderLookupInput) => guestOrderLookupSchema.parse(data))
  .handler(async ({ data }): Promise<GuestOrderLookupResult> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const rate = await checkCheckoutRateLimit(
      supabaseAdmin,
      "guest_lookup",
      requestIpMaterial(),
      20,
      600,
    );
    if (!rate.allowed) {
      return { ok: false, error: "rate_limited", message: RATE_LIMITED_MESSAGE };
    }
    const { data: res, error } = await loose(supabaseAdmin).rpc("guest_order_lookup", {
      _guest_token_hash: await hashOpaqueToken(data.token),
    });
    if (error) {
      if (isMissingCheckoutMigrationError(error)) {
        return {
          ok: false,
          error: "guest_lookup_unavailable",
          message: CHECKOUT_MIGRATION_MESSAGE,
        };
      }
      console.error("[checkout] guest lookup", error.code, redactForLog(error.message));
      return { ok: false, error: "not_found" };
    }
    if (!res) return { ok: false, error: "not_found" };
    const r = res as Record<string, unknown>;
    const items = Array.isArray(r["items"]) ? r["items"] : [];
    return {
      ok: true,
      order: {
        id: String(r["id"]),
        orderNumber: String(r["order_number"]),
        status: String(r["status"]),
        customerName: String(r["customer_name"] ?? ""),
        fulfillmentType: (r["fulfillment_type"] as FulfillmentType) ?? "delivery",
        deliveryDate: String(r["delivery_date"]),
        deliverySlot: String(r["delivery_slot"]),
        deliveryInstructions: (r["delivery_instructions"] as string | null) ?? null,
        substitutionPreference:
          (r["substitution_preference"] as SubstitutionPreference) ?? "contact_me",
        paymentMethod: (r["payment_method"] as string | null) ?? null,
        subtotal: Number(r["subtotal"]),
        deliveryFee: Number(r["delivery_fee"]),
        discount: Number(r["discount"]),
        total: Number(r["total"]),
        notes: (r["notes"] as string | null) ?? null,
        createdAt: String(r["created_at"]),
        items: items.map((raw) => {
          const i = raw as Record<string, unknown>;
          return {
            productId: String(i["product_id"]),
            name: String(i["name"] ?? ""),
            variantName: (i["variant_name"] as string | null) ?? null,
            quantity: Number(i["quantity"]),
            unitPrice: Number(i["unit_price"]),
            subtotal: Number(i["subtotal"]),
            saleMode: String(i["sale_mode"] ?? "unit"),
            estimatedGrams: i["estimated_grams"] == null ? null : Number(i["estimated_grams"]),
          };
        }),
      },
    };
  });

// ---------------------------------------------------------------------------
// Carrinho abandonado: consentimento manda no contato; recuperação por
// token emitido uma vez (só o hash é gravado).
// ---------------------------------------------------------------------------

export type SaveAbandonedCartResult =
  | {
      ok: true;
      id: string;
      status: string;
      consent: boolean;
      /** Só na primeira emissão; depois o link já enviado continua válido. */
      recoveryToken?: string;
      expiresAt: string;
    }
  | {
      ok: false;
      error: "items" | "rate_limited" | "abandoned_cart_unavailable" | "unavailable";
      message?: string;
      problems?: CheckoutProblem[];
    };

export const saveAbandonedCart = createServerFn({ method: "POST" })
  .inputValidator((data: SaveAbandonedCartInput) => saveAbandonedCartSchema.parse(data))
  .handler(async ({ data }): Promise<SaveAbandonedCartResult> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const rate = await checkCheckoutRateLimit(
      supabaseAdmin,
      "abandoned_cart",
      `${requestIpMaterial()}:${data.sessionId}`,
      30,
      600,
    );
    if (!rate.allowed) {
      return { ok: false, error: "rate_limited", message: RATE_LIMITED_MESSAGE };
    }
    // Subtotal recalculado do banco: o snapshot não confia em preço do cliente.
    const { lines, problems, dbError } = await recalculateCheckoutPrices(supabaseAdmin, data.items);
    if (dbError) return { ok: false, error: "unavailable" };
    if (problems.length) return { ok: false, error: "items", problems };

    const consent = data.consent === true;
    const phone = consent ? data.customerPhone?.trim() || null : null;
    const email = consent ? data.customerEmail?.trim() || null : null;
    const recoveryToken = consent && (phone || email) ? generateOpaqueToken() : null;
    const { data: res, error } = await loose(supabaseAdmin).rpc("abandoned_cart_upsert", {
      _session_key_hash: await sha256Hex(`nexxa-abandoned-session:${data.sessionId}`),
      _user_id: await resolveCheckoutUserId(supabaseAdmin),
      _store_id: lines[0]?.storeId ?? null,
      _customer_name: data.customerName?.trim() || null,
      _customer_phone: phone,
      _customer_email: email,
      _consent: consent,
      _items: data.items.map((i) => ({
        product_id: i.productId,
        quantity: i.quantity,
        ...(i.variantId ? { variant_id: i.variantId } : {}),
        ...(i.estimatedGrams != null ? { estimated_grams: i.estimatedGrams } : {}),
      })),
      _subtotal_cents: lines.reduce((acc, l) => acc + l.lineTotalCents, 0),
      _fulfillment_type: data.fulfillmentType,
      _recovery_token_hash: recoveryToken ? await hashOpaqueToken(recoveryToken) : null,
    });
    if (error || !res) {
      if (error && isMissingCheckoutMigrationError(error)) {
        return {
          ok: false,
          error: "abandoned_cart_unavailable",
          message: CHECKOUT_MIGRATION_MESSAGE,
        };
      }
      console.error("[checkout] abandoned upsert", error?.code, redactForLog(error?.message));
      return { ok: false, error: "unavailable" };
    }
    const r = res as Record<string, unknown>;
    if (r["ok"] !== true) return { ok: false, error: "unavailable" };
    return {
      ok: true,
      id: String(r["id"]),
      status: String(r["status"]),
      consent: r["consent"] === true,
      ...(recoveryToken && r["recovery_token_created"] === true ? { recoveryToken } : {}),
      expiresAt: String(r["expires_at"]),
    };
  });

export type RecoverAbandonedCartResult =
  | {
      ok: true;
      alreadyRecovered: boolean;
      fulfillmentType: FulfillmentType;
      customerName: string | null;
      subtotalCents: number;
      items: {
        productId: string;
        quantity: number;
        variantId?: string;
        estimatedGrams?: number;
      }[];
    }
  | {
      ok: false;
      error: "not_found" | "rate_limited" | "abandoned_cart_unavailable";
      message?: string;
    };

export const recoverAbandonedCart = createServerFn({ method: "POST" })
  .inputValidator((data: RecoverAbandonedCartInput) => recoverAbandonedCartSchema.parse(data))
  .handler(async ({ data }): Promise<RecoverAbandonedCartResult> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const rate = await checkCheckoutRateLimit(
      supabaseAdmin,
      "abandoned_cart",
      requestIpMaterial(),
      20,
      600,
    );
    if (!rate.allowed) {
      return { ok: false, error: "rate_limited", message: RATE_LIMITED_MESSAGE };
    }
    const { data: res, error } = await loose(supabaseAdmin).rpc("abandoned_cart_recover", {
      _recovery_token_hash: await hashOpaqueToken(data.token),
    });
    if (error) {
      if (isMissingCheckoutMigrationError(error)) {
        return {
          ok: false,
          error: "abandoned_cart_unavailable",
          message: CHECKOUT_MIGRATION_MESSAGE,
        };
      }
      console.error("[checkout] abandoned recover", error.code, redactForLog(error.message));
      return { ok: false, error: "not_found" };
    }
    if (!res) return { ok: false, error: "not_found" };
    const r = res as Record<string, unknown>;
    const items = Array.isArray(r["items"]) ? r["items"] : [];
    return {
      ok: true,
      alreadyRecovered: r["already_recovered"] === true,
      fulfillmentType: (r["fulfillment_type"] as FulfillmentType) ?? "delivery",
      customerName: (r["customer_name"] as string | null) ?? null,
      subtotalCents: Number(r["subtotal_cents"] ?? 0),
      items: items.map((raw) => {
        const i = raw as Record<string, unknown>;
        return {
          productId: String(i["product_id"]),
          quantity: Number(i["quantity"]),
          ...(i["variant_id"] ? { variantId: String(i["variant_id"]) } : {}),
          ...(i["estimated_grams"] != null ? { estimatedGrams: Number(i["estimated_grams"]) } : {}),
        };
      }),
    };
  });
