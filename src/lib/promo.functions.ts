import { isStoreScopedRow, resolveSingleStoreId, storeScopeOr } from "@/lib/store-resolver";
import { redactForLog } from "@/lib/security-core";
import { createServerFn } from "@tanstack/react-start";
import { getRequestHeader } from "@tanstack/react-start/server";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "@/integrations/supabase/types";
import { parseOrThrow } from "@/lib/admin-schemas";
import { assertPermission } from "@/lib/rbac-server";
import type { Permission } from "@/lib/rbac-core";
import { publicDb } from "@/lib/catalog.functions";
import { checkCheckoutRateLimit, requestIpMaterial } from "@/lib/checkout.functions";
import { quoteDeliveryRule } from "@/lib/ops-operation-core";
import {
  evaluatePromotions,
  promotionGateReason,
  type Promotion,
  type PromoLine,
  type PromoUsage,
} from "@/lib/promo-core";
import {
  COUPON_UNAVAILABLE_MESSAGE,
  DEFAULT_PROMO_TIMEZONE,
  PROMO_MIGRATION_MESSAGE,
  couponErrorMessage,
  getActivePromotionsSchema,
  isMissingPromoMigrationError,
  listPromotionMediaSchema,
  listPromotionsSchema,
  normalizeCouponCode,
  promotionIdSchema,
  savePromotionBannerSchema,
  savePromotionSchema,
  savePromotionShowcaseSchema,
  setPromotionStatusSchema,
  validateCouponSchema,
  type GetActivePromotionsInput,
  type ListPromotionMediaInput,
  type ListPromotionsInput,
  type PromotionIdInput,
  type SavePromotionBannerInput,
  type SavePromotionData,
  type SavePromotionInput,
  type SavePromotionShowcaseInput,
  type SetPromotionStatusInput,
  type ValidateCouponInput,
} from "@/lib/promo-schemas";

/**
 * Fase 22 — promoções e cupons (server functions).
 *
 * Contrato de banco: migration 0013 (drizzle/migrations/
 * 0013_fase22_promocoes_cupons.sql, ainda NÃO aplicada; aplicar depois
 * da 0012). Tabelas promotions/promotion_targets/promotion_banners/
 * promotion_showcases/promotion_redemptions/order_promotions e RPC
 * place_order_promo. Os tipos gerados ainda não conhecem essas tabelas:
 * acesso por tipos locais com cast controlado (LooseDb), como em
 * integration.functions.ts.
 *
 * Honestidade de estado: sem a migration, getActivePromotions devolve
 * listas vazias com migration_applied=false (nunca simula promoção),
 * validateCoupon devolve ok=false/coupon_unavailable e o painel falha
 * com PROMO_MIGRATION_MESSAGE. O pedido sem cupom continua pelo
 * place_order legado (orders.functions.ts).
 *
 * Preço nunca vem do navegador: validateCoupon busca produto/variação
 * no banco, monta as linhas em centavos e reavalia com o motor puro
 * promo-core.ts (mesma semântica da RPC). Cupom não vaza: a leitura
 * pública (RLS) só enxerga promoção automática ativa; a linha do cupom
 * é lida aqui no servidor (service role) e só o resultado volta.
 *
 * Admin: requireSupabaseAuth + permissão granular `campaigns.*` no
 * servidor (admin legado/proprietário têm todas). Depois da autorização,
 * o CRUD usa service role para `customer_id` nunca precisar de grant
 * público/autenticado; a leitura pública não seleciona essa coluna.
 */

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
  select(columns?: string, options?: { count?: "exact"; head?: boolean }): LooseQuery<T>;
  insert(rows: Record<string, Json> | Record<string, Json>[]): LooseQuery<T>;
  update(patch: Record<string, Json>): LooseQuery<T>;
  delete(): LooseQuery<T>;
  eq(column: string, value: unknown): LooseQuery<T>;
  neq(column: string, value: unknown): LooseQuery<T>;
  is(column: string, value: null): LooseQuery<T>;
  in(column: string, values: unknown[]): LooseQuery<T>;
  or(filter: string): LooseQuery<T>;
  order(column: string, options?: { ascending?: boolean; nullsFirst?: boolean }): LooseQuery<T>;
  range(from: number, to: number): LooseQuery<T>;
  limit(count: number): LooseQuery<T>;
  maybeSingle(): PromiseLike<LooseResult<T>>;
  single(): PromiseLike<LooseResult<T>>;
}
interface LooseDb {
  from<T = unknown>(table: string): LooseQuery<T>;
  rpc(fn: string, args?: Record<string, Json>): PromiseLike<LooseResult>;
}

const loose = (db: unknown): LooseDb => db as LooseDb;

// ---------------------------------------------------------------------------
// Tipos locais das tabelas da 0013
// ---------------------------------------------------------------------------

export interface PromotionRow {
  id: string;
  store_id: string | null;
  name: string;
  description: string | null;
  type: Promotion["type"];
  status: "draft" | "active" | "paused" | "ended";
  coupon_code: string | null;
  customer_id?: string | null;
  percent_bps: number | null;
  amount_cents: number | null;
  promo_price_cents: number | null;
  combo_price_cents: number | null;
  buy_qty: number | null;
  pay_qty: number | null;
  min_qty: number | null;
  min_subtotal_cents: number | null;
  max_qty: number | null;
  starts_at: string | null;
  ends_at: string | null;
  timezone: string;
  active_weekdays: number[] | null;
  start_time: string | null;
  end_time: string | null;
  priority: number;
  stackable: boolean;
  exclusive_group: string | null;
  audience: "all" | "first_purchase" | "specific_customer";
  usage_limit_total: number | null;
  usage_limit_per_customer: number | null;
  rule: { tiers?: { min_qty: number; percent_bps: number }[] };
  created_at: string;
  updated_at: string;
}

export interface PromotionTargetRow {
  id: string;
  promotion_id: string;
  target_type: "product" | "category" | "department" | "brand";
  product_id: string | null;
  category_slug: string | null;
  department_slug: string | null;
  brand: string | null;
  created_at: string;
}

export interface PromotionBannerRow {
  id: string;
  store_id: string | null;
  promotion_id: string | null;
  campaign: string;
  title: string;
  subtitle: string | null;
  image_url: string | null;
  image_media_id: string | null;
  link_url: string | null;
  sort_order: number;
  active: boolean;
  starts_at: string | null;
  ends_at: string | null;
  timezone: string;
  created_at: string;
  updated_at: string;
}

export interface PromotionShowcaseRow extends PromotionBannerRow {
  layout: "grid" | "carousel" | "hero";
}

export interface PromotionRedemptionRow {
  id: string;
  promotion_id: string;
  order_id: string;
  customer_id?: string | null;
  customer_phone: string | null;
  coupon_code: string | null;
  discount_cents: number;
  status: "redeemed" | "released";
  redeemed_at: string;
  released_at: string | null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function assertPromoPermission(db: Db, userId: string, permission: Permission) {
  await assertPermission(db, userId, permission);
}

/** Service role só depois da permissão granular acima. */
async function adminDb(): Promise<Db> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin as unknown as Db;
}

function dbFail(where: string, error: DbError, userMessage: string): never {
  console.error(`[promo] ${where}`, error.code ?? "", redactForLog(error.message ?? ""));
  if (isMissingPromoMigrationError(error)) throw new Error(PROMO_MIGRATION_MESSAGE);
  if (error.code === "23505") {
    throw new Error("Já existe uma promoção com este cupom nesta loja.");
  }
  if (error.code === "23503") {
    throw new Error("Referência inválida: confira loja, produto, departamento ou cliente.");
  }
  if (error.code === "23514") {
    throw new Error("Combinação inválida para este tipo de promoção. Confira os campos.");
  }
  throw new Error(userMessage);
}

const PUBLIC_PROMOTION_COLUMNS =
  "id, store_id, name, description, type, status, coupon_code, " +
  "percent_bps, amount_cents, promo_price_cents, combo_price_cents, buy_qty, " +
  "pay_qty, min_qty, min_subtotal_cents, max_qty, starts_at, ends_at, timezone, " +
  "active_weekdays, start_time, end_time, priority, stackable, exclusive_group, " +
  "audience, usage_limit_total, usage_limit_per_customer, rule, created_at, updated_at";
/** Admin/servidor: inclui o cliente exclusivo, fora da leitura pública. */
const ADMIN_PROMOTION_COLUMNS = PUBLIC_PROMOTION_COLUMNS.replace(
  "coupon_code, ",
  "coupon_code, customer_id, ",
);

/**
 * Linha do banco -> Promotion do promo-core. starts_at/ends_at NULL viram
 * janela aberta (época/futuro distante), como a RPC trata NULL.
 */
export function promotionRowToCore(
  row: PromotionRow,
  targets: readonly PromotionTargetRow[],
): Promotion {
  const productIds = targets
    .filter((t) => t.target_type === "product" && t.product_id)
    .map((t) => t.product_id as string);
  const categoryIds = targets
    .filter((t) => t.target_type === "category" && t.category_slug)
    .map((t) => t.category_slug as string);
  const department = targets.find((t) => t.target_type === "department")?.department_slug;
  const brand = targets.find((t) => t.target_type === "brand")?.brand;
  const tiers = (row.rule?.tiers ?? []).map((t) => ({
    minQty: t.min_qty,
    percentBps: t.percent_bps,
  }));
  return {
    id: row.id,
    name: row.name,
    ...(row.description ? { description: row.description } : {}),
    type: row.type,
    ...(row.coupon_code ? { couponCode: row.coupon_code } : {}),
    ...(row.percent_bps != null ? { percentBps: row.percent_bps } : {}),
    ...(row.amount_cents != null ? { amountCents: row.amount_cents } : {}),
    ...(row.promo_price_cents != null ? { promoPriceCents: row.promo_price_cents } : {}),
    ...(row.buy_qty != null ? { buyQty: row.buy_qty } : {}),
    ...(row.pay_qty != null ? { payQty: row.pay_qty } : {}),
    ...(tiers.length ? { tiers } : {}),
    ...(row.type === "combo" && productIds.length ? { comboProductIds: productIds } : {}),
    ...(row.combo_price_cents != null ? { comboPriceCents: row.combo_price_cents } : {}),
    ...(department ? { department } : {}),
    ...(brand ? { brand } : {}),
    ...(productIds.length ? { productIds } : {}),
    ...(categoryIds.length ? { categoryIds } : {}),
    startsAt: row.starts_at ?? "1970-01-01T00:00:00.000Z",
    endsAt: row.ends_at ?? "2999-12-31T23:59:59.999Z",
    ...(row.active_weekdays?.length ? { weekdays: row.active_weekdays } : {}),
    ...(row.start_time ? { startTime: row.start_time.slice(0, 5) } : {}),
    ...(row.end_time ? { endTime: row.end_time.slice(0, 5) } : {}),
    timezone: row.timezone || DEFAULT_PROMO_TIMEZONE,
    ...(row.usage_limit_total != null ? { usageLimit: row.usage_limit_total } : {}),
    ...(row.usage_limit_per_customer != null
      ? { perCustomerLimit: row.usage_limit_per_customer }
      : {}),
    ...(row.min_qty != null ? { minQty: row.min_qty } : {}),
    ...(row.max_qty != null ? { maxQty: row.max_qty } : {}),
    ...(row.min_subtotal_cents != null ? { minOrderCents: row.min_subtotal_cents } : {}),
    audience: row.audience,
    ...(row.customer_id ? { customerIds: [row.customer_id] } : {}),
    priority: row.priority,
    stackable: row.stackable,
    ...(row.exclusive_group ? { exclusiveGroup: row.exclusive_group } : {}),
    active: row.status === "active",
  };
}

async function loadTargets(
  db: unknown,
  promotionIds: readonly string[],
): Promise<Map<string, PromotionTargetRow[]>> {
  const byPromotion = new Map<string, PromotionTargetRow[]>();
  if (!promotionIds.length) return byPromotion;
  const { data, error } = await loose(db)
    .from<PromotionTargetRow[]>("promotion_targets")
    .select("*")
    .in("promotion_id", [...promotionIds])
    .limit(5000);
  if (error) dbFail("loadTargets", error, "Não foi possível carregar os alvos da promoção.");
  for (const target of data ?? []) {
    const list = byPromotion.get(target.promotion_id) ?? [];
    list.push(target);
    byPromotion.set(target.promotion_id, list);
  }
  return byPromotion;
}

/**
 * Contagem agregada filtrada (count exato, head): o banco conta, nenhuma
 * linha de resgate/pedido trafega. Null = erro (quem chama decide falhar
 * fechado em vez de prometer desconto sem conferir o limite).
 */
async function countExact(
  db: unknown,
  table: string,
  apply: (q: LooseQuery) => LooseQuery,
): Promise<{ count: number | null; error: DbError | null }> {
  const q = apply(loose(db).from(table).select("id", { count: "exact", head: true }));
  const { count, error } = await q;
  return { count: error ? null : (count ?? 0), error };
}

function inWindow(row: { starts_at: string | null; ends_at: string | null }, now: Date): boolean {
  if (row.starts_at && Date.parse(row.starts_at) > now.getTime()) return false;
  if (row.ends_at && Date.parse(row.ends_at) < now.getTime()) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Público: promoções automáticas ativas + banners/vitrines da campanha.
// Cupom NUNCA entra aqui (RLS + filtro coupon_code IS NULL). Sem a
// migration: listas vazias e migration_applied=false, sem simular nada.
// ---------------------------------------------------------------------------

export const getActivePromotions = createServerFn({ method: "GET" })
  .inputValidator((d: GetActivePromotionsInput) => parseOrThrow(getActivePromotionsSchema, d ?? {}))
  .handler(async ({ data }) => {
    const db = publicDb();
    // store_id do cliente é ignorado: escopo é a loja única do servidor.
    const storeId = await resolveSingleStoreId(db).catch(() => null);
    const empty = {
      migration_applied: false,
      migrationApplied: false,
      promotions: [] as (PromotionRow & { targets: PromotionTargetRow[]; core: Promotion })[],
      banners: [] as PromotionBannerRow[],
      showcases: [] as PromotionShowcaseRow[],
    };
    if (!storeId) return empty;
    const promotionsQuery = loose(db)
      .from<PromotionRow[]>("promotions")
      .select(PUBLIC_PROMOTION_COLUMNS)
      .eq("status", "active")
      .is("coupon_code", null)
      .or(storeScopeOr(storeId))
      .order("priority", { ascending: false })
      .limit(500);
    const promotions = await promotionsQuery;
    if (promotions.error) {
      if (isMissingPromoMigrationError(promotions.error)) return empty;
      dbFail("getActivePromotions", promotions.error, "Promoções indisponíveis no momento.");
    }
    const now = new Date();
    const candidates = (promotions.data ?? []).filter((row) => inWindow(row, now));

    // Elegibilidade completa da vitrine: badge não promete desconto que o
    // cliente não pode usar agora. Janela de dias/horário no timezone da
    // promoção (promo-core), audiência e limites de uso conferidos com
    // contagem agregada (count exato, só nas promoções com limite — sem
    // N+1 pesado nem baixar resgates). Visitante sem conta ainda pode ser
    // primeira compra / estar abaixo do limite por cliente: essas ficam,
    // com a condição exibida; já cliente específico só aparece para ele.
    let userId: string | null = null;
    const auth = getRequestHeader("authorization");
    if (auth?.startsWith("Bearer ")) {
      const { data: u } = await db.auth.getUser(auth.slice(7));
      userId = u.user?.id ?? null;
    }
    const isFirstPurchasePromo = (row: PromotionRow) =>
      row.audience === "first_purchase" || row.type === "first_purchase";
    const needsAdmin = candidates.some(
      (row) =>
        row.audience === "specific_customer" ||
        row.usage_limit_total != null ||
        (!!userId && (isFirstPurchasePromo(row) || row.usage_limit_per_customer != null)),
    );
    const admin = needsAdmin ? await adminDb().catch(() => null) : null;

    // customer_id nunca vai na leitura pública: confere no servidor, sem devolver.
    const specificCustomer = new Map<string, string | null>();
    const specificIds = candidates
      .filter((row) => row.audience === "specific_customer")
      .map((row) => row.id);
    if (admin && specificIds.length) {
      const { data: specificRows, error: specificError } = await loose(admin)
        .from<{ id: string; customer_id: string | null }[]>("promotions")
        .select("id, customer_id")
        .in("id", specificIds)
        .limit(500);
      if (specificError)
        console.error(
          "[promo] getActivePromotions customer",
          specificError.code,
          redactForLog(specificError.message),
        );
      for (const r of specificRows ?? []) specificCustomer.set(r.id, r.customer_id);
    }

    // Primeira compra de cliente logado: 1 contagem filtrada de pedidos.
    let hasPriorOrder: boolean | null = null;
    if (admin && userId && candidates.some(isFirstPurchasePromo)) {
      const { count, error } = await countExact(admin, "orders", (q) =>
        q.eq("user_id", userId as string).neq("status", "cancelled"),
      );
      if (error)
        console.error(
          "[promo] getActivePromotions prior orders",
          error.code,
          redactForLog(error.message),
        );
      hasPriorOrder = count == null ? null : count > 0;
    }

    // Limites de uso: count exato por promoção limitada, em paralelo.
    const usageById = new Map<string, { total?: number; customer?: number }>();
    const limited = candidates.filter(
      (row) => row.usage_limit_total != null || (userId && row.usage_limit_per_customer != null),
    );
    if (limited.length) {
      await Promise.all(
        limited.map(async (row) => {
          const usage: { total?: number; customer?: number } = {};
          if (!admin) {
            // Sem conferir o limite, não promete: marca como esgotado.
            if (row.usage_limit_total != null) usage.total = row.usage_limit_total;
            if (userId && row.usage_limit_per_customer != null)
              usage.customer = row.usage_limit_per_customer;
            usageById.set(row.id, usage);
            return;
          }
          if (row.usage_limit_total != null) {
            const { count, error } = await countExact(admin, "promotion_redemptions", (q) =>
              q.eq("promotion_id", row.id).eq("status", "redeemed"),
            );
            if (error)
              console.error(
                "[promo] getActivePromotions usage",
                error.code,
                redactForLog(error.message),
              );
            usage.total = count ?? row.usage_limit_total;
          }
          if (userId && row.usage_limit_per_customer != null) {
            const { count, error } = await countExact(admin, "promotion_redemptions", (q) =>
              q
                .eq("promotion_id", row.id)
                .eq("status", "redeemed")
                .eq("customer_id", userId as string),
            );
            if (error)
              console.error(
                "[promo] getActivePromotions usage customer",
                error.code,
                redactForLog(error.message),
              );
            usage.customer = count ?? row.usage_limit_per_customer;
          }
          usageById.set(row.id, usage);
        }),
      );
    }

    const rows = candidates.filter((row) => {
      if (row.audience === "specific_customer") {
        if (!userId || specificCustomer.get(row.id) !== userId) return false;
      }
      if (isFirstPurchasePromo(row) && userId && hasPriorOrder !== false) return false;
      // Janela completa + limites pelo motor puro (audiência já tratada
      // acima; pedido mínimo é do carrinho e fica como condição exibida).
      const core = promotionRowToCore(row, []);
      const gate = promotionGateReason(
        {
          ...core,
          audience: "all",
          type:
            core.type === "first_purchase" || core.type === "customer_coupon"
              ? "percent"
              : core.type,
          customerIds: undefined,
        },
        { now, usage: usageById.get(row.id) },
      );
      return gate === null;
    });
    const filteredOutIds = new Set(
      candidates.filter((row) => !rows.some((r) => r.id === row.id)).map((row) => row.id),
    );
    const targets = await loadTargets(
      db,
      rows.map((row) => row.id),
    );
    const mediaQuery = (table: string) => {
      let q = loose(db)
        .from<(PromotionBannerRow | PromotionShowcaseRow)[]>(table)
        .select("*")
        .eq("active", true)
        .order("sort_order", { ascending: true })
        .limit(200);
      q = q.or(storeScopeOr(storeId));
      return q;
    };
    const [banners, showcases] = await Promise.all([
      mediaQuery("promotion_banners"),
      mediaQuery("promotion_showcases"),
    ]);
    if (banners.error) dbFail("getActiveBanners", banners.error, "Banners indisponíveis.");
    if (showcases.error) dbFail("getActiveShowcases", showcases.error, "Vitrines indisponíveis.");
    return {
      migration_applied: true,
      migrationApplied: true,
      promotions: rows.map((row) => ({
        ...row,
        targets: targets.get(row.id) ?? [],
        core: promotionRowToCore(row, targets.get(row.id) ?? []),
      })),
      banners: ((banners.data ?? []) as PromotionBannerRow[]).filter(
        (row) => inWindow(row, now) && !(row.promotion_id && filteredOutIds.has(row.promotion_id)),
      ),
      showcases: ((showcases.data ?? []) as PromotionShowcaseRow[]).filter(
        (row) => inWindow(row, now) && !(row.promotion_id && filteredOutIds.has(row.promotion_id)),
      ),
    };
  });

// ---------------------------------------------------------------------------
// Validar cupom no checkout: servidor busca os produtos, monta as linhas
// em centavos e reavalia com o promo-core junto das automáticas (para
// bloqueio/grupo exclusivo valerem igual à RPC). Não consome uso: quem
// consome é place_order_promo, sob lock, na transação do pedido.
// ---------------------------------------------------------------------------

interface ProductPriceRow {
  id: string;
  brand: string;
  category_slug: string;
  subcategory: string | null;
  price: number;
  store_id: string | null;
  sale_mode: string;
  price_per_kg: number | null;
  default_grams: number | null;
  active: boolean;
}

export type ValidateCouponResult =
  | {
      ok: true;
      /** Nulo na estimativa só de promoções automáticas. */
      couponCode: string | null;
      promotionId: string | null;
      promotionName: string | null;
      subtotalCents: number;
      /** Compatibilidade: desconto total de MERCADORIA (automáticas + cupom). */
      discountCents: number;
      merchandiseDiscountCents: number;
      automaticDiscountCents: number;
      automaticMerchandiseDiscountCents: number;
      couponDiscountCents: number;
      couponMerchandiseDiscountCents: number;
      shippingDiscountCents: number;
      totalDiscountCents: number;
      deliveryFeeCents: number | null;
      totalCents: number;
      applied: {
        promotionId: string;
        name: string;
        type: string;
        discountCents: number;
        coupon: boolean;
      }[];
    }
  | { ok: false; error: string; message: string };

export type EstimatePromotionsResult = ValidateCouponResult;

const REJECT_TO_COUPON_ERROR: Record<string, string> = {
  inactive: "inactive",
  not_started: "not_started",
  expired: "expired",
  weekday_not_allowed: "not_started",
  outside_hours: "not_started",
  invalid_coupon: "not_found",
  invalid_promotion: "inactive",
  not_first_purchase: "first_purchase_only",
  customer_not_eligible: "customer_mismatch",
  usage_limit_reached: "usage_limit",
  per_customer_limit_reached: "customer_limit",
  min_order_not_met: "min_order",
  min_qty_not_met: "not_applicable",
  no_eligible_items: "not_applicable",
  combo_incomplete: "not_applicable",
  blocked_by_non_stackable: "exclusive_conflict",
  exclusive_group: "exclusive_conflict",
  no_discount: "not_applicable",
};

export const validateCoupon = createServerFn({ method: "POST" })
  .inputValidator((d: ValidateCouponInput) => parseOrThrow(validateCouponSchema, d))
  .handler(async ({ data }): Promise<ValidateCouponResult> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const couponCode = normalizeCouponCode(data.couponCode);
    // Fase 38: anti-enumeração de cupom (20/10min por IP confiável).
    // Estimativa automática sem cupom é leitura comum do carrinho e usa
    // balde/limite próprios, sem afrouxar a enumeração de códigos.
    const rl = await checkCheckoutRateLimit(
      supabaseAdmin,
      "quote",
      couponCode ? `coupon:${requestIpMaterial()}` : `promo-estimate:${requestIpMaterial()}`,
      couponCode ? 20 : 180,
      600,
    );
    if (!rl.allowed)
      return { ok: false, error: "coupon_unavailable", message: COUPON_UNAVAILABLE_MESSAGE };
    const fail = (error: string): ValidateCouponResult => ({
      ok: false,
      error,
      message: couponErrorMessage(error),
    });

    // Cliente com conta: token verificado aqui, nunca user_id do browser.
    let userId: string | null = null;
    const auth = getRequestHeader("authorization");
    if (auth?.startsWith("Bearer ")) {
      const { data: u } = await supabaseAdmin.auth.getUser(auth.slice(7));
      userId = u.user?.id ?? null;
    }
    const phoneDigits = (data.customerPhone ?? "").replace(/\D/g, "");

    // Produtos/variações do banco: preço, marca, departamento, subcategoria.
    const productIds = [...new Set(data.items.map((i) => i.productId))];
    const { data: productRows, error: productsError } = await loose(supabaseAdmin)
      .from<ProductPriceRow[]>("products")
      .select(
        "id, brand, category_slug, subcategory, price, store_id, sale_mode, price_per_kg, default_grams, active",
      )
      .in("id", productIds)
      .limit(500);
    if (productsError) {
      console.error(
        "[promo] validateCoupon products",
        productsError.code,
        redactForLog(productsError.message),
      );
      return fail("coupon_unavailable");
    }
    const products = new Map((productRows ?? []).map((p) => [p.id, p]));
    const variantIds = [
      ...new Set(data.items.map((i) => i.variantId).filter((v): v is string => Boolean(v))),
    ];
    const variants = new Map<string, { id: string; product_id: string; price: number }>();
    if (variantIds.length) {
      const { data: variantRows, error: variantsError } = await loose(supabaseAdmin)
        .from<{ id: string; product_id: string; price: number; status: string }[]>(
          "product_variants",
        )
        .select("id, product_id, price, status")
        .in("id", variantIds)
        .limit(500);
      if (variantsError) {
        console.error(
          "[promo] validateCoupon variants",
          variantsError.code,
          redactForLog(variantsError.message),
        );
        return fail("coupon_unavailable");
      }
      for (const v of variantRows ?? []) {
        if (v.status === "active") variants.set(v.id, v);
      }
    }

    const lines: PromoLine[] = [];
    const orderStoreId: string | null = await resolveSingleStoreId(supabaseAdmin).catch(() => null);
    if (!orderStoreId) return fail("coupon_unavailable");
    for (const item of data.items) {
      const product = products.get(item.productId);
      if (!product || !product.active || !isStoreScopedRow(product.store_id, orderStoreId))
        return fail("not_applicable");
      let unitPriceCents: number;
      if (product.sale_mode === "weight") {
        const grams = item.estimatedGrams ?? product.default_grams;
        if (!grams || product.price_per_kg == null) return fail("not_applicable");
        unitPriceCents = Math.round((Number(product.price_per_kg) * grams) / 10);
      } else if (item.variantId) {
        const variant = variants.get(item.variantId);
        if (!variant || variant.product_id !== product.id) return fail("not_applicable");
        unitPriceCents = Math.round(Number(variant.price) * 100);
      } else {
        unitPriceCents = Math.round(Number(product.price) * 100);
      }
      lines.push({
        productId: product.id,
        ...(product.subcategory ? { categoryId: product.subcategory } : {}),
        department: product.category_slug,
        brand: product.brand,
        qty: item.quantity,
        unitPriceCents,
        ...(item.estimatedGrams ? { weightGrams: item.estimatedGrams } : {}),
      });
    }
    const subtotalCents = lines.reduce((a, l) => a + l.qty * l.unitPriceCents, 0);

    // Promoções da loja: automáticas ativas + a do cupom (qualquer status,
    // para o motivo da recusa ser o certo). Leitura server-side apenas.
    let promotionsQuery = loose(supabaseAdmin)
      .from<PromotionRow[]>("promotions")
      .select(ADMIN_PROMOTION_COLUMNS)
      .limit(500);
    promotionsQuery = couponCode
      ? orderStoreId
        ? promotionsQuery.or(
            `and(coupon_code.is.null,status.eq.active,or(store_id.eq.${orderStoreId},store_id.is.null)),coupon_code.eq.${couponCode}`,
          )
        : promotionsQuery.or(
            `and(coupon_code.is.null,status.eq.active,store_id.is.null),coupon_code.eq.${couponCode}`,
          )
      : orderStoreId
        ? promotionsQuery.or(
            `and(coupon_code.is.null,status.eq.active,or(store_id.eq.${orderStoreId},store_id.is.null))`,
          )
        : promotionsQuery.or(`and(coupon_code.is.null,status.eq.active,store_id.is.null)`);
    const promotions = await promotionsQuery;
    if (promotions.error) {
      if (isMissingPromoMigrationError(promotions.error)) {
        return { ok: false, error: "coupon_unavailable", message: COUPON_UNAVAILABLE_MESSAGE };
      }
      console.error(
        "[promo] validateCoupon promotions",
        promotions.error.code,
        redactForLog(promotions.error.message),
      );
      return fail("coupon_unavailable");
    }
    const rows = (promotions.data ?? []).filter((row) =>
      isStoreScopedRow(row.store_id, orderStoreId),
    );
    const couponRow = couponCode
      ? rows
          .filter((row) => row.coupon_code === couponCode)
          .sort((a, b) => Number(b.status !== "ended") - Number(a.status !== "ended"))[0]
      : undefined;
    if (couponCode && !couponRow) return fail("not_found");

    const targets = await loadTargets(
      supabaseAdmin,
      rows.map((row) => row.id),
    );

    // Uso atual + primeira compra: contagem agregada filtrada (count
    // exato, head) só nas promoções com limite / primeira compra — nada de
    // baixar até 10 mil resgates/pedidos sem filtro para contar no cliente.
    const usage: Record<string, PromoUsage> = {};
    const identityOr = [
      ...(userId ? [`customer_id.eq.${userId}`] : []),
      ...(phoneDigits ? [`customer_phone.eq.${phoneDigits}`] : []),
    ].join(",");
    const limitedRows = rows.filter(
      (row) =>
        row.usage_limit_total != null ||
        (row.usage_limit_per_customer != null && (userId || phoneDigits)),
    );
    let usageFailed = false;
    await Promise.all(
      limitedRows.map(async (row) => {
        const entry: PromoUsage = {};
        if (row.usage_limit_total != null) {
          const { count, error } = await countExact(supabaseAdmin, "promotion_redemptions", (q) =>
            q.eq("promotion_id", row.id).eq("status", "redeemed"),
          );
          if (error && !isMissingPromoMigrationError(error)) {
            console.error(
              "[promo] validateCoupon redemptions",
              error.code,
              redactForLog(error.message),
            );
            usageFailed = true;
          }
          entry.total = count ?? 0;
        }
        if (row.usage_limit_per_customer != null && identityOr) {
          const { count, error } = await countExact(supabaseAdmin, "promotion_redemptions", (q) =>
            q.eq("promotion_id", row.id).eq("status", "redeemed").or(identityOr),
          );
          if (error && !isMissingPromoMigrationError(error)) {
            console.error(
              "[promo] validateCoupon redemptions customer",
              error.code,
              redactForLog(error.message),
            );
            usageFailed = true;
          }
          entry.customer = count ?? 0;
        }
        usage[row.id] = entry;
      }),
    );
    if (usageFailed) return fail("coupon_unavailable");

    let isFirstPurchase = false;
    const needsFirstPurchase = rows.some(
      (row) => row.audience === "first_purchase" || row.type === "first_purchase",
    );
    if (needsFirstPurchase && (userId || phoneDigits)) {
      // Telefone do pedido pode estar formatado ("(11) 9..."): ilike com os
      // dígitos separados por % casa qualquer formatação, filtrado no banco.
      const phonePattern = phoneDigits ? `%${phoneDigits.split("").join("%")}%` : null;
      const priorOr = [
        ...(userId ? [`user_id.eq.${userId}`] : []),
        ...(phonePattern ? [`customer_phone.ilike.${phonePattern}`] : []),
      ].join(",");
      const { count, error } = await countExact(supabaseAdmin, "orders", (q) =>
        q.neq("status", "cancelled").or(priorOr),
      );
      if (error) {
        console.error(
          "[promo] validateCoupon prior orders",
          error.code,
          redactForLog(error.message),
        );
        return fail("coupon_unavailable");
      }
      isFirstPurchase = (count ?? 0) === 0;
    }

    // Frete pelo servidor quando há CEP (mesma regra do place_order);
    // sem CEP, free_shipping valida sem valor de frete conhecido.
    let deliveryFeeCents: number | null = null;
    if (data.cep) {
      const cepDigits = data.cep.replace(/\D/g, "");
      const [{ data: settings }, { data: zones }] = await Promise.all([
        loose(supabaseAdmin)
          .from<{ delivery_fee: number; free_threshold: number | null }>("delivery_settings")
          .select("delivery_fee, free_threshold")
          .maybeSingle(),
        loose(supabaseAdmin)
          .from<
            { cep_start: string; cep_end: string; fee_override: number | null; active: boolean }[]
          >("delivery_zones")
          .select("cep_start, cep_end, fee_override, active")
          .eq("active", true)
          .limit(500),
      ]);
      // Frete pela mesma regra pura do quote do checkout/simulador.
      if (settings) {
        deliveryFeeCents = quoteDeliveryRule({
          cep: cepDigits,
          subtotalCents,
          settings: {
            minOrderCents: null,
            feeCents: Math.round(Number(settings.delivery_fee) * 100),
            freeThresholdCents:
              settings.free_threshold == null
                ? null
                : Math.round(Number(settings.free_threshold) * 100),
            deliveryEnabled: true,
            pickupEnabled: true,
            minLeadMinutes: 0,
            maxDaysAhead: 0,
          },
          zones: (zones ?? []).map((z) => ({
            cepStart: z.cep_start,
            cepEnd: z.cep_end,
            feeOverrideCents:
              z.fee_override == null ? null : Math.round(Number(z.fee_override) * 100),
            active: z.active,
          })),
        }).feeCents;
      }
    }

    const result = evaluatePromotions({
      lines,
      promotions: rows.map((row) => promotionRowToCore(row, targets.get(row.id) ?? [])),
      ...(couponCode ? { couponCode } : {}),
      ...(userId ? { customerId: userId } : {}),
      isFirstPurchase,
      deliveryFeeCents: deliveryFeeCents ?? 0,
      usage,
    });

    const appliedCoupon = couponRow
      ? result.applied.find((a) => a.promotionId === couponRow.id)
      : undefined;
    if (couponRow && !appliedCoupon) {
      const rejectedCoupon = result.rejected.find((r) => r.promotionId === couponRow.id);
      return fail(REJECT_TO_COUPON_ERROR[rejectedCoupon?.reason ?? ""] ?? "not_applicable");
    }
    const couponDiscountCents = appliedCoupon?.discountCents ?? 0;
    const couponMerchandiseDiscountCents =
      appliedCoupon && appliedCoupon.type !== "free_shipping" ? couponDiscountCents : 0;
    const couponShippingDiscountCents =
      appliedCoupon?.type === "free_shipping" ? couponDiscountCents : 0;
    const merchandiseDiscountCents = result.discountCents;
    const automaticMerchandiseDiscountCents = Math.max(
      0,
      merchandiseDiscountCents - couponMerchandiseDiscountCents,
    );
    const automaticShippingDiscountCents = Math.max(
      0,
      result.shippingDiscountCents - couponShippingDiscountCents,
    );
    return {
      ok: true,
      couponCode,
      promotionId: couponRow?.id ?? null,
      promotionName: couponRow?.name ?? null,
      subtotalCents: result.subtotalCents,
      discountCents: merchandiseDiscountCents,
      merchandiseDiscountCents,
      automaticDiscountCents: automaticMerchandiseDiscountCents + automaticShippingDiscountCents,
      automaticMerchandiseDiscountCents,
      couponDiscountCents,
      couponMerchandiseDiscountCents,
      shippingDiscountCents: result.shippingDiscountCents,
      totalDiscountCents: merchandiseDiscountCents + result.shippingDiscountCents,
      deliveryFeeCents,
      totalCents: result.totalCents,
      applied: result.applied.map((a) => ({
        promotionId: a.promotionId,
        name: a.name,
        type: a.type,
        discountCents: a.discountCents,
        coupon: couponRow != null && a.promotionId === couponRow.id,
      })),
    };
  });

// ---------------------------------------------------------------------------
// Painel admin: CRUD, duplicar, ativar/encerrar e desempenho.
// ---------------------------------------------------------------------------

function promotionWriteRow(data: SavePromotionData, userId: string): Record<string, Json> {
  return {
    store_id: data.store_id ?? null,
    name: data.name,
    description: data.description ?? null,
    type: data.type,
    status: data.status,
    coupon_code: data.coupon_code ?? null,
    customer_id: data.customer_id ?? null,
    percent_bps: data.percent_bps ?? null,
    amount_cents: data.amount_cents ?? null,
    promo_price_cents: data.promo_price_cents ?? null,
    combo_price_cents: data.combo_price_cents ?? null,
    buy_qty: data.buy_qty ?? null,
    pay_qty: data.pay_qty ?? null,
    min_qty: data.min_qty ?? null,
    min_subtotal_cents: data.min_subtotal_cents ?? null,
    max_qty: data.max_qty ?? null,
    starts_at: data.starts_at ?? null,
    ends_at: data.ends_at ?? null,
    timezone: data.timezone,
    active_weekdays: data.active_weekdays?.length ? data.active_weekdays : null,
    start_time: data.start_time ?? null,
    end_time: data.end_time ?? null,
    priority: data.priority,
    stackable: data.stackable,
    exclusive_group: data.exclusive_group ?? null,
    audience: data.audience,
    usage_limit_total: data.usage_limit_total ?? null,
    usage_limit_per_customer: data.usage_limit_per_customer ?? null,
    rule: data.rule as unknown as Json,
    updated_by: userId,
  };
}

async function replaceTargets(db: Db, promotionId: string, data: SavePromotionData) {
  const removed = await loose(db)
    .from("promotion_targets")
    .delete()
    .eq("promotion_id", promotionId);
  if (removed.error)
    dbFail("replaceTargetsDelete", removed.error, "Não foi possível salvar os alvos.");
  if (!data.targets.length) return;
  const inserted = await loose(db)
    .from("promotion_targets")
    .insert(
      data.targets.map((t) => ({
        promotion_id: promotionId,
        target_type: t.target_type,
        product_id: t.product_id ?? null,
        category_slug: t.category_slug ?? null,
        department_slug: t.department_slug ?? null,
        brand: t.brand ?? null,
      })),
    );
  if (inserted.error)
    dbFail("replaceTargetsInsert", inserted.error, "Não foi possível salvar os alvos.");
}

export const listPromotions = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: ListPromotionsInput) => parseOrThrow(listPromotionsSchema, d ?? {}))
  .handler(async ({ data, context }) => {
    await assertPromoPermission(context.supabase, context.userId, "campaigns.view");
    const db = await adminDb();
    let q = loose(db)
      .from<PromotionRow[]>("promotions")
      .select(ADMIN_PROMOTION_COLUMNS, { count: "exact" })
      .order("priority", { ascending: false })
      .order("created_at", { ascending: false })
      .range(data.offset, data.offset + data.limit - 1);
    if (data.store_id) q = q.eq("store_id", data.store_id);
    if (data.status) q = q.eq("status", data.status);
    if (data.type) q = q.eq("type", data.type);
    const { data: rows, error, count } = await q;
    if (error) dbFail("listPromotions", error, "Não foi possível carregar as promoções.");
    const targets = await loadTargets(
      db,
      (rows ?? []).map((row) => row.id),
    );
    return {
      items: (rows ?? []).map((row) => ({ ...row, targets: targets.get(row.id) ?? [] })),
      total: count ?? rows?.length ?? 0,
    };
  });

export const getPromotion = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: PromotionIdInput) => parseOrThrow(promotionIdSchema, d))
  .handler(async ({ data, context }) => {
    await assertPromoPermission(context.supabase, context.userId, "campaigns.view");
    const db = await adminDb();
    const { data: row, error } = await loose(db)
      .from<PromotionRow>("promotions")
      .select(ADMIN_PROMOTION_COLUMNS)
      .eq("id", data.id)
      .maybeSingle();
    if (error) dbFail("getPromotion", error, "Não foi possível carregar a promoção.");
    if (!row) throw new Error("Promoção não encontrada.");
    const targets = await loadTargets(db, [row.id]);
    return { promotion: { ...row, targets: targets.get(row.id) ?? [] } };
  });

export const savePromotion = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: SavePromotionInput) => parseOrThrow(savePromotionSchema, d))
  .handler(async ({ data, context }) => {
    await assertPromoPermission(
      context.supabase,
      context.userId,
      data.id ? "campaigns.edit" : "campaigns.create",
    );
    const db = await adminDb();
    const row = promotionWriteRow(data, context.userId);
    const q = data.id
      ? loose(db)
          .from<PromotionRow>("promotions")
          .update(row)
          .eq("id", data.id)
          .select(ADMIN_PROMOTION_COLUMNS)
      : loose(db)
          .from<PromotionRow>("promotions")
          .insert({ ...row, created_by: context.userId })
          .select(ADMIN_PROMOTION_COLUMNS);
    const { data: saved, error } = await q.single();
    if (error || !saved) {
      dbFail(
        "savePromotion",
        error ?? { message: "sem retorno" },
        "Não foi possível salvar a promoção.",
      );
    }
    await replaceTargets(db, saved.id, data);
    const targets = await loadTargets(db, [saved.id]);
    return { ok: true, promotion: { ...saved, targets: targets.get(saved.id) ?? [] } };
  });

export const deletePromotion = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: PromotionIdInput) => parseOrThrow(promotionIdSchema, d))
  .handler(async ({ data, context }) => {
    await assertPromoPermission(context.supabase, context.userId, "campaigns.delete");
    const db = await adminDb();
    // Com resgate, excluir apagaria a trilha: encerra em vez de apagar.
    const { data: redemptions, error: redemptionsError } = await loose(db)
      .from<{ id: string }[]>("promotion_redemptions")
      .select("id")
      .eq("promotion_id", data.id)
      .limit(1);
    if (redemptionsError) {
      dbFail("deletePromotionCheck", redemptionsError, "Não foi possível excluir a promoção.");
    }
    if (redemptions?.length) {
      throw new Error("Promoção com uso registrado não pode ser excluída; encerre a promoção.");
    }
    const { error } = await loose(db).from("promotions").delete().eq("id", data.id);
    if (error) dbFail("deletePromotion", error, "Não foi possível excluir a promoção.");
    return { ok: true };
  });

export const duplicatePromotion = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: PromotionIdInput) => parseOrThrow(promotionIdSchema, d))
  .handler(async ({ data, context }) => {
    await assertPromoPermission(context.supabase, context.userId, "campaigns.create");
    const db = await adminDb();
    const { data: original, error } = await loose(db)
      .from<PromotionRow>("promotions")
      .select(ADMIN_PROMOTION_COLUMNS)
      .eq("id", data.id)
      .maybeSingle();
    if (error) dbFail("duplicatePromotionRead", error, "Não foi possível duplicar a promoção.");
    if (!original) throw new Error("Promoção não encontrada.");
    const targets = await loadTargets(db, [original.id]);
    // Cópia nasce rascunho; cupom ganha sufixo -COPIA (código é único
    // por loja e customer_coupon exige código+cliente) para o operador
    // revisar antes de ativar.
    const copy: Record<string, Json> = {
      store_id: original.store_id,
      name: `${original.name} (cópia)`.slice(0, 120),
      description: original.description,
      type: original.type,
      status: "draft",
      coupon_code: original.coupon_code ? `${original.coupon_code}-COPIA`.slice(0, 40) : null,
      customer_id: original.customer_id ?? null,
      percent_bps: original.percent_bps,
      amount_cents: original.amount_cents,
      promo_price_cents: original.promo_price_cents,
      combo_price_cents: original.combo_price_cents,
      buy_qty: original.buy_qty,
      pay_qty: original.pay_qty,
      min_qty: original.min_qty,
      min_subtotal_cents: original.min_subtotal_cents,
      max_qty: original.max_qty,
      starts_at: original.starts_at,
      ends_at: original.ends_at,
      timezone: original.timezone,
      active_weekdays: original.active_weekdays,
      start_time: original.start_time,
      end_time: original.end_time,
      priority: original.priority,
      stackable: original.stackable,
      exclusive_group: original.exclusive_group,
      audience: original.audience,
      usage_limit_total: original.usage_limit_total,
      usage_limit_per_customer: original.usage_limit_per_customer,
      rule: original.rule as unknown as Json,
      created_by: context.userId,
      updated_by: context.userId,
    };
    const { data: saved, error: insertError } = await loose(db)
      .from<PromotionRow>("promotions")
      .insert(copy)
      .select(ADMIN_PROMOTION_COLUMNS)
      .single();
    if (insertError || !saved) {
      dbFail(
        "duplicatePromotion",
        insertError ?? { message: "sem retorno" },
        "Não foi possível duplicar a promoção.",
      );
    }
    const originalTargets = targets.get(original.id) ?? [];
    if (originalTargets.length) {
      const inserted = await loose(db)
        .from("promotion_targets")
        .insert(
          originalTargets.map((t) => ({
            promotion_id: saved.id,
            target_type: t.target_type,
            product_id: t.product_id,
            category_slug: t.category_slug,
            department_slug: t.department_slug,
            brand: t.brand,
          })),
        );
      if (inserted.error) {
        dbFail(
          "duplicatePromotionTargets",
          inserted.error,
          "Cópia criada sem os alvos; confira a promoção.",
        );
      }
    }
    return {
      ok: true,
      promotion: {
        ...saved,
        targets: originalTargets.map((t) => ({ ...t, promotion_id: saved.id })),
      },
    };
  });

export const setPromotionStatus = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: SetPromotionStatusInput) => parseOrThrow(setPromotionStatusSchema, d))
  .handler(async ({ data, context }) => {
    await assertPromoPermission(context.supabase, context.userId, "campaigns.edit");
    const db = await adminDb();
    const { data: saved, error } = await loose(db)
      .from<PromotionRow>("promotions")
      .update({ status: data.status, updated_by: context.userId })
      .eq("id", data.id)
      .select(ADMIN_PROMOTION_COLUMNS)
      .single();
    if (error || !saved) {
      dbFail(
        "setPromotionStatus",
        error ?? { message: "sem retorno" },
        "Não foi possível mudar o status da promoção.",
      );
    }
    return { ok: true, promotion: saved };
  });

/** Ativar = status active (janela continua valendo). */
export const activatePromotion = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: PromotionIdInput) => parseOrThrow(promotionIdSchema, d))
  .handler(async ({ data, context }) => {
    await assertPromoPermission(context.supabase, context.userId, "campaigns.edit");
    const db = await adminDb();
    const { data: saved, error } = await loose(db)
      .from<PromotionRow>("promotions")
      .update({ status: "active", updated_by: context.userId })
      .eq("id", data.id)
      .select(ADMIN_PROMOTION_COLUMNS)
      .single();
    if (error || !saved) {
      dbFail(
        "activatePromotion",
        error ?? { message: "sem retorno" },
        "Não foi possível ativar a promoção.",
      );
    }
    return { ok: true, promotion: saved };
  });

/** Encerrar = status ended (libera o código do cupom para reuso futuro). */
export const endPromotion = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: PromotionIdInput) => parseOrThrow(promotionIdSchema, d))
  .handler(async ({ data, context }) => {
    await assertPromoPermission(context.supabase, context.userId, "campaigns.edit");
    const db = await adminDb();
    const { data: saved, error } = await loose(db)
      .from<PromotionRow>("promotions")
      .update({ status: "ended", updated_by: context.userId })
      .eq("id", data.id)
      .select(ADMIN_PROMOTION_COLUMNS)
      .single();
    if (error || !saved) {
      dbFail(
        "endPromotion",
        error ?? { message: "sem retorno" },
        "Não foi possível encerrar a promoção.",
      );
    }
    return { ok: true, promotion: saved };
  });

/**
 * Desempenho a partir dos resgates reais (promotion_redemptions):
 * usos vivos, liberados por cancelamento, desconto total e pedidos.
 * Sem resgate = zeros reais, nunca número inventado.
 */
export const getPromotionPerformance = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: PromotionIdInput) => parseOrThrow(promotionIdSchema, d))
  .handler(async ({ data, context }) => {
    await assertPromoPermission(context.supabase, context.userId, "campaigns.view");
    const db = await adminDb();
    const { data: rows, error } = await loose(db)
      .from<PromotionRedemptionRow[]>("promotion_redemptions")
      .select(
        "id, promotion_id, order_id, customer_id, discount_cents, status, redeemed_at, released_at",
      )
      .eq("promotion_id", data.id)
      .order("redeemed_at", { ascending: false })
      .limit(10000);
    if (error) dbFail("getPromotionPerformance", error, "Não foi possível carregar o desempenho.");
    const all = rows ?? [];
    const redeemed = all.filter((r) => r.status === "redeemed");
    const released = all.filter((r) => r.status === "released");
    const discountCents = redeemed.reduce((a, r) => a + r.discount_cents, 0);
    return {
      promotion_id: data.id,
      redemptions: redeemed.length,
      released: released.length,
      orders: new Set(redeemed.map((r) => r.order_id)).size,
      customers: new Set(redeemed.map((r) => r.customer_id).filter(Boolean)).size,
      discount_cents: discountCents,
      average_discount_cents: redeemed.length ? Math.round(discountCents / redeemed.length) : 0,
      last_redeemed_at: redeemed[0]?.redeemed_at ?? null,
    };
  });

// ---------------------------------------------------------------------------
// Painel admin: banners e vitrines de campanha.
// ---------------------------------------------------------------------------

function mediaWriteRow(
  data: {
    store_id?: string | null | undefined;
    promotion_id?: string | null | undefined;
    campaign: string;
    title: string;
    subtitle?: string | null | undefined;
    image_url?: string | null | undefined;
    image_media_id?: string | null | undefined;
    link_url?: string | null | undefined;
    sort_order: number;
    active: boolean;
    starts_at?: string | null | undefined;
    ends_at?: string | null | undefined;
    timezone: string;
  },
  userId: string,
): Record<string, Json> {
  return {
    store_id: data.store_id ?? null,
    promotion_id: data.promotion_id ?? null,
    campaign: data.campaign,
    title: data.title,
    subtitle: data.subtitle ?? null,
    image_url: data.image_url ?? null,
    image_media_id: data.image_media_id ?? null,
    link_url: data.link_url ?? null,
    sort_order: data.sort_order,
    active: data.active,
    starts_at: data.starts_at ?? null,
    ends_at: data.ends_at ?? null,
    timezone: data.timezone,
    updated_by: userId,
  };
}

export const listPromotionBanners = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: ListPromotionMediaInput) => parseOrThrow(listPromotionMediaSchema, d ?? {}))
  .handler(async ({ data, context }) => {
    await assertPromoPermission(context.supabase, context.userId, "campaigns.view");
    const db = await adminDb();
    let q = loose(db)
      .from<PromotionBannerRow[]>("promotion_banners")
      .select("*")
      .order("sort_order", { ascending: true })
      .limit(500);
    if (data.store_id) q = q.eq("store_id", data.store_id);
    if (data.campaign) q = q.eq("campaign", data.campaign);
    const { data: rows, error } = await q;
    if (error) dbFail("listPromotionBanners", error, "Não foi possível carregar os banners.");
    return { items: rows ?? [] };
  });

export const savePromotionBanner = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: SavePromotionBannerInput) => parseOrThrow(savePromotionBannerSchema, d))
  .handler(async ({ data, context }) => {
    await assertPromoPermission(
      context.supabase,
      context.userId,
      data.id ? "campaigns.edit" : "campaigns.create",
    );
    const db = await adminDb();
    const row = mediaWriteRow(data, context.userId);
    const q = data.id
      ? loose(db)
          .from<PromotionBannerRow>("promotion_banners")
          .update(row)
          .eq("id", data.id)
          .select("*")
      : loose(db)
          .from<PromotionBannerRow>("promotion_banners")
          .insert({ ...row, created_by: context.userId })
          .select("*");
    const { data: saved, error } = await q.single();
    if (error || !saved) {
      dbFail(
        "savePromotionBanner",
        error ?? { message: "sem retorno" },
        "Não foi possível salvar o banner.",
      );
    }
    return { ok: true, banner: saved };
  });

export const deletePromotionBanner = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: PromotionIdInput) => parseOrThrow(promotionIdSchema, d))
  .handler(async ({ data, context }) => {
    await assertPromoPermission(context.supabase, context.userId, "campaigns.delete");
    const db = await adminDb();
    const { error } = await loose(db).from("promotion_banners").delete().eq("id", data.id);
    if (error) dbFail("deletePromotionBanner", error, "Não foi possível excluir o banner.");
    return { ok: true };
  });

export const listPromotionShowcases = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: ListPromotionMediaInput) => parseOrThrow(listPromotionMediaSchema, d ?? {}))
  .handler(async ({ data, context }) => {
    await assertPromoPermission(context.supabase, context.userId, "campaigns.view");
    const db = await adminDb();
    let q = loose(db)
      .from<PromotionShowcaseRow[]>("promotion_showcases")
      .select("*")
      .order("sort_order", { ascending: true })
      .limit(500);
    if (data.store_id) q = q.eq("store_id", data.store_id);
    if (data.campaign) q = q.eq("campaign", data.campaign);
    const { data: rows, error } = await q;
    if (error) dbFail("listPromotionShowcases", error, "Não foi possível carregar as vitrines.");
    return { items: rows ?? [] };
  });

export const savePromotionShowcase = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: SavePromotionShowcaseInput) => parseOrThrow(savePromotionShowcaseSchema, d))
  .handler(async ({ data, context }) => {
    await assertPromoPermission(
      context.supabase,
      context.userId,
      data.id ? "campaigns.edit" : "campaigns.create",
    );
    const db = await adminDb();
    const row = { ...mediaWriteRow(data, context.userId), layout: data.layout };
    const q = data.id
      ? loose(db)
          .from<PromotionShowcaseRow>("promotion_showcases")
          .update(row)
          .eq("id", data.id)
          .select("*")
      : loose(db)
          .from<PromotionShowcaseRow>("promotion_showcases")
          .insert({ ...row, created_by: context.userId })
          .select("*");
    const { data: saved, error } = await q.single();
    if (error || !saved) {
      dbFail(
        "savePromotionShowcase",
        error ?? { message: "sem retorno" },
        "Não foi possível salvar a vitrine.",
      );
    }
    return { ok: true, showcase: saved };
  });

export const deletePromotionShowcase = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: PromotionIdInput) => parseOrThrow(promotionIdSchema, d))
  .handler(async ({ data, context }) => {
    await assertPromoPermission(context.supabase, context.userId, "campaigns.delete");
    const db = await adminDb();
    const { error } = await loose(db).from("promotion_showcases").delete().eq("id", data.id);
    if (error) dbFail("deletePromotionShowcase", error, "Não foi possível excluir a vitrine.");
    return { ok: true };
  });

/** Aliases do contrato original do painel (mesmas funções, sem duplicar regra). */
export const listPromotionsAdmin = listPromotions;
export const promotionPerformance = getPromotionPerformance;

/** Estimativa de automáticas + cupom opcional (mesmo motor do validateCoupon). */
export const estimatePromotions = validateCoupon;
