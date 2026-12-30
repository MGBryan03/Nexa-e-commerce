import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { redactForLog } from "@/lib/security-core";
import { assertPermission } from "@/lib/rbac-server";
import { parseOrThrow } from "@/lib/admin-schemas";
import {
  averageMinutes,
  cancellationReasons,
  checkoutAbandonment,
  normalizeDashboardPreferences,
  normalizeStorefrontConfig,
  type DashboardPreferences,
  type PriceHistoryEntry,
  type StorefrontConfig,
  type StorefrontVersion,
} from "@/lib/fase26-29-core";

/**
 * Fases 26–29 — server functions.
 *
 * Leitura sob RLS como o usuário (sem service role), permissão granular
 * no servidor. Fonte ausente (migration não aplicada, integração não
 * conectada) devolve `null`/flag explícita — nunca zero inventado.
 * Persistência nova (preferências/metas, editor versionado, histórico
 * de preços) depende da migration 0038: sem ela, erro honesto e a UI
 * mantém rascunho local rotulado.
 */

type Row = Record<string, unknown>;
interface DbError {
  code?: string;
  message?: string;
}
interface LooseQuery extends PromiseLike<{
  data: Row[] | null;
  error: DbError | null;
  count?: number | null;
}> {
  select(columns: string, options?: { count?: string; head?: boolean }): LooseQuery;
  eq(column: string, value: unknown): LooseQuery;
  neq(column: string, value: unknown): LooseQuery;
  in(column: string, values: unknown[]): LooseQuery;
  is(column: string, value: null): LooseQuery;
  or(filter: string): LooseQuery;
  lt(column: string, value: unknown): LooseQuery;
  lte(column: string, value: unknown): LooseQuery;
  gt(column: string, value: unknown): LooseQuery;
  gte(column: string, value: unknown): LooseQuery;
  order(column: string, options?: { ascending?: boolean }): LooseQuery;
  limit(n: number): LooseQuery;
  range(from: number, to: number): LooseQuery;
}
interface LooseDb {
  from(table: string): LooseQuery;
  rpc(
    fn: string,
    args?: Record<string, unknown>,
  ): PromiseLike<{ data: unknown; error: DbError | null }>;
}
const loose = (db: unknown): LooseDb => db as LooseDb;

const isMissing = (e: DbError | null) =>
  !!e &&
  (["42P01", "42883", "42703", "PGRST202", "PGRST204", "PGRST205"].includes(e.code ?? "") ||
    /does not exist|could not find|schema cache/i.test(e.message ?? ""));

function logError(where: string, e: DbError | null) {
  if (e) console.error(`[fase26-29] ${where}`, e.code ?? "", redactForLog(e.message ?? ""));
}

/** Contagem exata; null quando a fonte não existe/está indisponível. */
async function countRows(
  db: LooseDb,
  where: string,
  build: (q: LooseQuery) => LooseQuery,
  table: string,
): Promise<number | null> {
  const res = await build(db.from(table).select("id", { count: "exact", head: true }));
  if (res.error) {
    if (!isMissing(res.error)) logError(where, res.error);
    return null;
  }
  return res.count ?? 0;
}

async function pagedRows(
  db: LooseDb,
  where: string,
  table: string,
  columns: string,
  build: (q: LooseQuery) => LooseQuery,
  cap = 20000,
): Promise<Row[] | null> {
  const rows: Row[] = [];
  for (let from = 0; from < cap; from += 1000) {
    const res = await build(db.from(table).select(columns)).range(
      from,
      Math.min(from + 999, cap - 1),
    );
    if (res.error) {
      if (!isMissing(res.error)) logError(where, res.error);
      return null;
    }
    rows.push(...(res.data ?? []));
    if (!res.data || res.data.length < 1000) break;
  }
  return rows;
}

const ACTIVE = [
  "pending_confirmation",
  "confirmed",
  "preparing",
  "ready_for_delivery",
  "out_for_delivery",
];
const CONFIRMED = ["confirmed", "preparing", "ready_for_delivery", "out_for_delivery", "delivered"];

// ---------------------------------------------------------------------------
// Fase 26 — contagens reais dos indicadores clicáveis
// ---------------------------------------------------------------------------

export interface OwnerIndicatorCounts {
  /** null = fonte indisponível neste ambiente (não é zero). */
  noPhoto: number | null;
  invalidPrice: number | null;
  pendingPayments: number | null;
  inactiveCustomers: number | null;
  abandonedCarts: number | null;
  /** Só carrinhos com consentimento de contato (recuperação autorizada). */
  abandonedCartsConsented: number | null;
  pendingDeliveries: number | null;
  stockDivergences: number | null;
  integrationFailures: number | null;
  /** false = nenhuma conexão de integração ativa (não conectado). */
  integrationConnected: boolean | null;
  /** Faturamento confirmado do mês (reais) p/ meta mensal; null sem leitura. */
  monthRevenue: number | null;
  monthOrders: number | null;
  previousMonthRevenue: number | null;
}

export const getOwnerIndicatorCounts = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<OwnerIndicatorCounts> => {
    await assertPermission(context.supabase, context.userId, "dashboard.view");
    const db = loose(context.supabase);
    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    const inactiveSince = new Date(now.getTime() - 60 * 86400000).toISOString();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const prevMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);

    const [
      noPhoto,
      invalidPriceRows,
      pendingPayments,
      abandonedCarts,
      abandonedCartsConsented,
      pendingDeliveries,
      stockDivergences,
      integrationFailures,
      integrationConnectedCount,
      monthRows,
      prevMonthRows,
      recentBuyers,
      allBuyers,
    ] = await Promise.all([
      countRows(db, "noPhoto", (q) => q.eq("active", true).is("image_url", null), "products"),
      pagedRows(
        db,
        "invalidPrice",
        "products",
        "id, price, old_price, sale_mode, price_per_kg",
        (q) => q.eq("active", true).order("id"),
      ),
      countRows(
        db,
        "pendingPayments",
        (q) => q.in("status", ["pending", "processing", "authorized"]).eq("sandbox", false),
        "payment_transactions",
      ),
      countRows(
        db,
        "abandonedCarts",
        (q) => q.eq("status", "active").lt("expires_at", now.toISOString()),
        "abandoned_carts",
      ),
      countRows(
        db,
        "abandonedCartsConsented",
        (q) => q.eq("status", "active").eq("consent", true).lt("expires_at", now.toISOString()),
        "abandoned_carts",
      ),
      countRows(
        db,
        "pendingDeliveries",
        (q) => q.in("status", ACTIVE).lte("delivery_date", today).neq("fulfillment_type", "pickup"),
        "orders",
      ),
      countRows(db, "stockDivergences", (q) => q.neq("divergence_qty", 0), "inventory_count_items"),
      countRows(
        db,
        "integrationFailures",
        (q) => q.in("status", ["dead_letter", "failed"]),
        "integration_outbox",
      ),
      countRows(
        db,
        "integrationConnected",
        (q) => q.neq("status", "disabled"),
        "integration_connections",
      ),
      pagedRows(db, "monthRevenue", "orders", "total, status", (q) =>
        q.in("status", CONFIRMED).gte("created_at", monthStart.toISOString()).order("created_at"),
      ),
      pagedRows(db, "prevMonthRevenue", "orders", "total, status", (q) =>
        q
          .in("status", CONFIRMED)
          .gte("created_at", prevMonthStart.toISOString())
          .lt("created_at", monthStart.toISOString())
          .order("created_at"),
      ),
      pagedRows(db, "recentBuyers", "orders", "user_id", (q) =>
        q.in("status", CONFIRMED).gte("created_at", inactiveSince).order("created_at"),
      ),
      pagedRows(db, "allBuyers", "orders", "user_id", (q) =>
        q.in("status", CONFIRMED).order("created_at"),
      ),
    ]);

    const invalidPrice =
      invalidPriceRows == null
        ? null
        : invalidPriceRows.filter((p) => {
            const price = Number(p["price"]);
            const perKg = p["price_per_kg"] == null ? null : Number(p["price_per_kg"]);
            if (p["sale_mode"] === "weight") return !(perKg != null && perKg > 0);
            return !(Number.isFinite(price) && price > 0);
          }).length;

    // Inativo = já comprou (confirmado) e não compra há 60+ dias.
    let inactiveCustomers: number | null = null;
    if (recentBuyers && allBuyers) {
      const recent = new Set(recentBuyers.map((r) => r["user_id"]).filter(Boolean));
      const ever = new Set(allBuyers.map((r) => r["user_id"]).filter(Boolean));
      inactiveCustomers = [...ever].filter((id) => !recent.has(id)).length;
    }

    const sum = (rows: Row[] | null) =>
      rows == null
        ? null
        : Math.round(rows.reduce((s, r) => s + Number(r["total"] || 0), 0) * 100) / 100;

    return {
      noPhoto,
      invalidPrice,
      pendingPayments,
      inactiveCustomers,
      abandonedCarts,
      abandonedCartsConsented,
      pendingDeliveries,
      stockDivergences,
      // Sem conexão ativa não há falha contável: null, nunca zero.
      integrationFailures:
        integrationConnectedCount == null || integrationConnectedCount === 0
          ? null
          : integrationFailures,
      integrationConnected:
        integrationConnectedCount == null ? null : integrationConnectedCount > 0,
      monthRevenue: sum(monthRows),
      monthOrders: monthRows?.length ?? null,
      previousMonthRevenue: sum(prevMonthRows),
    };
  });

// ---------------------------------------------------------------------------
// Fase 26 — preferências/metas persistidas (0038)
// ---------------------------------------------------------------------------

export interface DashboardPreferencesResult {
  preferences: DashboardPreferences;
  /** false = 0038 não aplicada; UI usa cópia local rotulada. */
  persisted: boolean;
}

export const getDashboardPreferences = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<DashboardPreferencesResult> => {
    await assertPermission(context.supabase, context.userId, "dashboard.view");
    const res = await loose(context.supabase).rpc("get_dashboard_preferences");
    if (res.error) {
      if (!isMissing(res.error)) logError("getDashboardPreferences", res.error);
      return { preferences: normalizeDashboardPreferences(null), persisted: false };
    }
    const raw = (res.data ?? {}) as Row;
    return {
      preferences: normalizeDashboardPreferences(raw),
      persisted: raw["persisted"] === true,
    };
  });

const preferencesSchema = z
  .object({
    order: z.array(z.string().max(40)).max(32),
    hidden: z.array(z.string().max(40)).max(32),
    dailyGoalCents: z.number().int().positive().max(100_000_000_00).nullable(),
    monthlyGoalCents: z.number().int().positive().max(100_000_000_00).nullable(),
  })
  .strip();

export const saveDashboardPreferences = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => parseOrThrow(preferencesSchema, d ?? {}))
  .handler(async ({ context, data }): Promise<DashboardPreferencesResult> => {
    await assertPermission(context.supabase, context.userId, "dashboard.view");
    const normalized = normalizeDashboardPreferences(data);
    const res = await loose(context.supabase).rpc("save_dashboard_preferences", {
      _order: normalized.order,
      _hidden: normalized.hidden,
      _daily_goal_cents: normalized.dailyGoalCents,
      _monthly_goal_cents: normalized.monthlyGoalCents,
    });
    if (res.error) {
      logError("saveDashboardPreferences", res.error);
      throw new Error(
        isMissing(res.error)
          ? "Preferências do painel requerem a migration 0038, ainda não aplicada neste ambiente. A cópia local foi mantida neste navegador."
          : "Não foi possível salvar as preferências do painel.",
      );
    }
    return { preferences: normalizeDashboardPreferences(res.data), persisted: true };
  });

// ---------------------------------------------------------------------------
// Fase 27 — editor visual versionado (0038)
// ---------------------------------------------------------------------------

export interface StorefrontEditorState {
  versions: StorefrontVersion[];
  /** false = 0038 não aplicada; editor trabalha em rascunho local. */
  available: boolean;
}

function mapVersion(raw: unknown): StorefrontVersion | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Row;
  const status = r["status"];
  if (!["draft", "scheduled", "published", "archived"].includes(String(status))) return null;
  return {
    id: String(r["id"] ?? ""),
    version: Number(r["version"] ?? 0),
    status: status as StorefrontVersion["status"],
    config: normalizeStorefrontConfig(r["config"]),
    publishAt: typeof r["publish_at"] === "string" ? r["publish_at"] : null,
    createdAt: typeof r["created_at"] === "string" ? r["created_at"] : "",
    publishedAt: typeof r["published_at"] === "string" ? r["published_at"] : null,
    note: typeof r["note"] === "string" ? r["note"] : "",
  };
}

export const listStorefrontVersions = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<StorefrontEditorState> => {
    await assertPermission(context.supabase, context.userId, "settings.view");
    const res = await loose(context.supabase).rpc("storefront_editor_list", { _store_id: null });
    if (res.error) {
      if (!isMissing(res.error)) logError("listStorefrontVersions", res.error);
      return { versions: [], available: false };
    }
    const versions = (Array.isArray(res.data) ? res.data : [])
      .map(mapVersion)
      .filter((v): v is StorefrontVersion => v != null);
    return { versions, available: true };
  });

const editorSaveSchema = z
  .object({
    config: z.record(z.unknown()),
    status: z.enum(["draft", "scheduled", "published"]),
    publishAt: z.string().datetime({ offset: true }).nullable().optional(),
    note: z.string().trim().max(300).optional(),
  })
  .strip();

export const saveStorefrontVersion = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => parseOrThrow(editorSaveSchema, d ?? {}))
  .handler(async ({ context, data }): Promise<{ version: StorefrontVersion }> => {
    await assertPermission(context.supabase, context.userId, "settings.edit");
    const config = normalizeStorefrontConfig(data.config);
    const res = await loose(context.supabase).rpc("storefront_editor_save", {
      _config: config as unknown as Record<string, unknown>,
      _status: data.status,
      _publish_at: data.publishAt ?? null,
      _note: data.note ?? null,
      _store_id: null,
    });
    if (res.error) {
      logError("saveStorefrontVersion", res.error);
      throw new Error(
        isMissing(res.error)
          ? "Editor visual requer a migration 0038, ainda não aplicada neste ambiente. Nada foi publicado; o rascunho local foi mantido."
          : /agendamento/.test(res.error.message ?? "")
            ? "Agendamento precisa ser em data/hora futura."
            : "Não foi possível salvar a versão da loja.",
      );
    }
    const version = mapVersion(res.data);
    if (!version) throw new Error("Não foi possível salvar a versão da loja.");
    return { version };
  });

export const restoreStorefrontVersion = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) =>
    parseOrThrow(z.object({ versionId: z.string().uuid() }).strip(), d ?? {}),
  )
  .handler(async ({ context, data }): Promise<{ version: StorefrontVersion }> => {
    await assertPermission(context.supabase, context.userId, "settings.edit");
    const res = await loose(context.supabase).rpc("storefront_editor_restore", {
      _version_id: data.versionId,
      _store_id: null,
    });
    if (res.error) {
      logError("restoreStorefrontVersion", res.error);
      throw new Error(
        isMissing(res.error)
          ? "Restaurar versão requer a migration 0038, ainda não aplicada neste ambiente."
          : "Não foi possível restaurar a versão escolhida.",
      );
    }
    const version = mapVersion(res.data);
    if (!version) throw new Error("Não foi possível restaurar a versão escolhida.");
    return { version };
  });

export interface PublishedStorefront {
  config: StorefrontConfig;
  version: number | null;
}

/** Vitrine: config vigente ou padrão Matos (sem versão/0038). */
export const getPublishedStorefrontConfig = createServerFn({ method: "GET" }).handler(
  async (): Promise<PublishedStorefront> => {
    try {
      const { createClient } = await import("@supabase/supabase-js");
      const url = process.env["SUPABASE_URL"];
      const key = process.env["SUPABASE_PUBLISHABLE_KEY"];
      if (!url || !key) return { config: normalizeStorefrontConfig(null), version: null };
      const client = createClient(url, key, { auth: { persistSession: false } });
      const res = await loose(client).rpc("storefront_published_config", { _store_id: null });
      if (res.error || !res.data) return { config: normalizeStorefrontConfig(null), version: null };
      const raw = res.data as Row;
      return {
        config: normalizeStorefrontConfig(raw["config"]),
        version: typeof raw["version"] === "number" ? raw["version"] : null,
      };
    } catch {
      return { config: normalizeStorefrontConfig(null), version: null };
    }
  },
);

// ---------------------------------------------------------------------------
// Fase 28 — histórico de preços (0038)
// ---------------------------------------------------------------------------

export const listProductPriceHistory = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) =>
    parseOrThrow(z.object({ productId: z.string().trim().min(1).max(80) }).strip(), d ?? {}),
  )
  .handler(
    async ({ context, data }): Promise<{ entries: PriceHistoryEntry[]; available: boolean }> => {
      await assertPermission(context.supabase, context.userId, "products.view");
      const res = await loose(context.supabase).rpc("product_price_history_list", {
        _product_id: data.productId,
        _limit: 50,
      });
      if (res.error) {
        if (!isMissing(res.error)) logError("listProductPriceHistory", res.error);
        return { entries: [], available: false };
      }
      const entries = (Array.isArray(res.data) ? res.data : []).map((raw) => {
        const r = raw as Row;
        return {
          productId: String(r["product_id"] ?? data.productId),
          variantId: typeof r["variant_id"] === "string" ? r["variant_id"] : null,
          oldPriceCents: r["old_price_cents"] == null ? null : Number(r["old_price_cents"]),
          newPriceCents: Number(r["new_price_cents"] ?? 0),
          changedAt: typeof r["changed_at"] === "string" ? r["changed_at"] : "",
          source: typeof r["source"] === "string" ? r["source"] : "painel",
        };
      });
      return { entries, available: true };
    },
  );

// ---------------------------------------------------------------------------
// Fase 29 — extras de BI (demanda 0037 fica em bi.functions)
// ---------------------------------------------------------------------------

export interface BiCommercialExtras {
  topCustomers: { label: string; orders: number; totalCents: number }[];
  repeatRatePercent: number | null;
  abandonment: ReturnType<typeof checkoutAbandonment> | null;
  /** Consentimento de recuperação entre os carrinhos ativos. */
  abandonedConsented: number | null;
  pickingMinutes: { average: number | null; samples: number };
  deliveryMinutes: { average: number | null; samples: number };
  cancellations: ReturnType<typeof cancellationReasons>;
  cancelledOrders: number;
  /** Canal físico só com integração real conectada; senão indisponível. */
  physicalChannel: { connected: boolean | null; note: string };
}

const extrasSchema = z
  .object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  })
  .strip()
  .refine((d) => d.from <= d.to, { message: "Período inválido." });

export const getBiCommercialExtras = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => parseOrThrow(extrasSchema, d ?? {}))
  .handler(async ({ context, data }): Promise<BiCommercialExtras> => {
    await assertPermission(context.supabase, context.userId, "reports.view");
    const db = loose(context.supabase);
    const fromIso = `${data.from}T00:00:00-03:00`;
    const toDate = new Date(`${data.to}T00:00:00Z`);
    toDate.setUTCDate(toDate.getUTCDate() + 1);
    const toIso = `${toDate.toISOString().slice(0, 10)}T00:00:00-03:00`;

    const [orders, carts, events, integrationCount] = await Promise.all([
      pagedRows(
        db,
        "biExtrasOrders",
        "orders",
        "id, user_id, customer_name, total, status, created_at, confirmed_at, picking_started_at, checked_at, dispatched_at, delivered_at, cancelled_at",
        (q) => q.gte("created_at", fromIso).lt("created_at", toIso).order("created_at"),
      ),
      pagedRows(db, "biExtrasCarts", "abandoned_carts", "status, consent, created_at", (q) =>
        q.gte("created_at", fromIso).lt("created_at", toIso).order("created_at"),
      ),
      pagedRows(
        db,
        "biExtrasEvents",
        "order_events",
        "order_id, event_type, to_operational_status, reason, created_at",
        (q) => q.gte("created_at", fromIso).lt("created_at", toIso).order("created_at"),
      ),
      countRows(
        db,
        "biExtrasIntegration",
        (q) => q.neq("status", "disabled"),
        "integration_connections",
      ),
    ]);

    const confirmed = (orders ?? []).filter((o) => CONFIRMED.includes(String(o["status"])));
    const byCustomer = new Map<string, { label: string; orders: number; totalCents: number }>();
    for (const o of confirmed) {
      const key = String(o["user_id"] ?? o["customer_name"] ?? "sem-identificacao");
      const row = byCustomer.get(key) ?? {
        label:
          typeof o["customer_name"] === "string" && o["customer_name"]
            ? o["customer_name"]
            : "Cliente sem cadastro",
        orders: 0,
        totalCents: 0,
      };
      row.orders += 1;
      row.totalCents += Math.round(Number(o["total"] || 0) * 100);
      byCustomer.set(key, row);
    }
    const customers = [...byCustomer.values()].sort((a, b) => b.totalCents - a.totalCents);
    const repeatRatePercent =
      customers.length === 0
        ? null
        : Math.round((customers.filter((c) => c.orders >= 2).length / customers.length) * 1000) /
          10;

    const abandonment =
      carts == null
        ? null
        : checkoutAbandonment({
            activeCarts: carts.filter((c) => c["status"] === "active").length,
            convertedCarts: carts.filter(
              (c) => c["status"] === "converted" || c["status"] === "recovered",
            ).length,
            expiredCarts: carts.filter(
              (c) => c["status"] === "expired" || c["status"] === "discarded",
            ).length,
          });

    const cancelled = (orders ?? []).filter((o) => o["status"] === "cancelled");
    const cancelledIds = new Set(cancelled.map((o) => String(o["id"])));
    const reasons = (events ?? [])
      .filter(
        (e) =>
          cancelledIds.has(String(e["order_id"])) &&
          (e["to_operational_status"] === "cancelled" ||
            String(e["event_type"]).includes("cancel")),
      )
      .map((e) => (typeof e["reason"] === "string" ? e["reason"] : null));
    // Pedido cancelado sem evento de motivo entra como "não registrado".
    while (reasons.length < cancelled.length) reasons.push(null);

    return {
      topCustomers: customers.slice(0, 10),
      repeatRatePercent,
      abandonment,
      abandonedConsented:
        carts == null
          ? null
          : carts.filter((c) => c["status"] === "active" && c["consent"] === true).length,
      pickingMinutes: averageMinutes(
        confirmed.map((o) => ({
          from: typeof o["picking_started_at"] === "string" ? o["picking_started_at"] : null,
          to: typeof o["checked_at"] === "string" ? o["checked_at"] : null,
        })),
      ),
      deliveryMinutes: averageMinutes(
        confirmed.map((o) => ({
          from: typeof o["dispatched_at"] === "string" ? o["dispatched_at"] : null,
          to: typeof o["delivered_at"] === "string" ? o["delivered_at"] : null,
        })),
      ),
      cancellations: cancellationReasons(
        reasons.slice(0, Math.max(cancelled.length, reasons.length)),
      ),
      cancelledOrders: cancelled.length,
      physicalChannel: {
        connected: integrationCount == null ? null : integrationCount > 0,
        note:
          integrationCount != null && integrationCount > 0
            ? "Há conexão de integração ativa, mas vendas físicas só entram na comparação quando o ERP/PDV enviar eventos de venda homologados — nenhum número físico é estimado aqui."
            : "Sem integração ERP/PDV conectada: comparação físico × digital indisponível. O digital acima é só a loja online.",
      },
    };
  });
