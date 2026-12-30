import { createServerFn } from "@tanstack/react-start";
import { redactForLog } from "@/lib/security-core";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  Database,
  Json,
  Tables,
  TablesInsert,
  TablesUpdate,
} from "@/integrations/supabase/types";
import {
  authorityBlock,
  isMissingIntegrationMigrationError,
  type IntegrationConnectionLike,
} from "@/lib/integration-schemas";
import {
  ACTIVE_ORDER_STATUSES,
  buildAdminDashboard,
  dashboardWindows,
  isMissingPaymentTableError,
  localDateString,
  type DashboardPaymentRow,
} from "@/lib/admin-dashboard-core";
import { assertPermission } from "@/lib/rbac-server";
import { STORE_SLUG } from "@/config/store";
import {
  adminDashboardSchema,
  adminOrdersPageSchema,
  adminProductsPageSchema,
  adminVariantsPageSchema,
  importHistorySchema,
  storeOperationHistorySchema,
  storeOperationStateSchema,
  bulkEditProductsSchema,
  deleteVariantSchema,
  duplicateProductSchema,
  getStoreSettingsSchema,
  listOrdersSchema,
  listVariantsSchema,
  orderIdSchema,
  registerActualWeightSchema,
  parseOrThrow,
  saveCategorySchema,
  saveProductSchema,
  saveVariantSchema,
  storeSettingsSchema,
  updateOrderSchema,
} from "@/lib/admin-schemas";

type Db = SupabaseClient<Database>;

/** Toda função administrativa valida o papel no servidor; o banco reforça via RLS. */
/** Registra só código e mensagem do banco (sem dados do pedido/cliente) e devolve um texto seguro. */
function dbFail(
  where: string,
  error: { code?: string; message?: string },
  userMessage: string,
): never {
  console.error(`[admin] ${where}`, error.code ?? "", redactForLog(error.message ?? ""));
  throw new Error(userMessage);
}

type LooseRpcResult = {
  data: unknown;
  error: { code?: string; message?: string } | null;
};
/** RPCs da 0037 ainda fora dos tipos gerados. */
const looseRpc = (db: Db) =>
  db as unknown as {
    rpc: (fn: string, args?: Record<string, unknown>) => PromiseLike<LooseRpcResult>;
  };
const isMissingRpcError = (e: { code?: string; message?: string } | null) =>
  !!e &&
  (e.code === "PGRST202" ||
    e.code === "42883" ||
    /could not find the function|function .* does not exist/i.test(e.message ?? ""));

/**
 * Fase 21: preço/promoção com fonte oficial no ERP/PDV (authority='erp'
 * em conexão não desligada da loja) não se edita no painel — a alteração
 * viria do sistema externo e seria sobrescrita na sincronização.
 * Sem a migration 0012 não há conexão nem bloqueio (estado atual).
 */
async function assertErpAuthorityAllowsPriceEdit(
  db: Db,
  storeId: string | null | undefined,
  domains: readonly ("price" | "promo")[],
) {
  if (!domains.length) return;
  const looseDb = db as unknown as {
    from: (table: string) => {
      select: (columns: string) => PromiseLike<{
        data: (IntegrationConnectionLike & { name?: string })[] | null;
        error: { code?: string; message?: string } | null;
      }>;
    };
  };
  const { data, error } = await looseDb
    .from("integration_connections")
    .select("name, store_id, status, authority");
  if (error) {
    if (isMissingIntegrationMigrationError(error)) return;
    dbFail("priceAuthority", error, "Não foi possível verificar a fonte oficial do preço.");
  }
  for (const domain of domains) {
    const blocking = authorityBlock(data ?? [], storeId, domain);
    if (blocking) {
      throw new Error(
        domain === "price"
          ? "Preço controlado pelo ERP/PDV nesta loja: altere no sistema externo, não no painel."
          : "Promoção controlada pelo ERP/PDV nesta loja: altere no sistema externo, não no painel.",
      );
    }
  }
}

const priceChanged = (before: unknown, after: unknown) =>
  after !== undefined &&
  (before == null || after == null ? before !== after : Number(before) !== Number(after));

export const checkIsAdmin = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { data } = await context.supabase.rpc("has_role", {
      _user_id: context.userId,
      _role: "admin",
    });
    return { isAdmin: !!data };
  });

/**
 * Fase 28 — dashboard real: período (1/7/30 dias) × anterior
 * equivalente, faturamento confirmado, recebido × pendente (só com
 * registro em payment_transactions/0015; sem ela, null + flag),
 * entregas do dia/atrasadas, estoque crítico/esgotado e alertas.
 * Agregação pura em admin-dashboard-core.ts; aqui só leitura sob
 * RLS como admin (sem service role). Campos legados preservados.
 */
const DASHBOARD_ORDERS_LIMIT = 20000;

export const getAdminDashboard = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d?: { days?: 1 | 7 | 30 }) => parseOrThrow(adminDashboardSchema, d ?? {}))
  .handler(async ({ context, data }) => {
    const db = context.supabase;
    // RBAC granular no servidor, com admin legado/proprietário tendo
    // todas as permissões. Onde a RLS/RPC de domínio ainda exige
    // has_role(admin), funcionário não legado pode passar aqui e ser
    // recusado no banco — limitação registrada, sem afrouxar a RLS.
    await assertPermission(db, context.userId, "dashboard.view");
    const now = new Date();
    const { previousStart, weekStart } = dashboardWindows(data.days, now);
    const fetchFrom = previousStart < weekStart ? previousStart : weekStart;
    const today = localDateString(now);

    // Agregação sem truncar: leitura paginada por range (páginas de
    // 1000, teto do PostgREST) em vez de limit/slice de mil IDs — o
    // topProducts e o recebido não cortam em silêncio. Teto de
    // segurança alto continua existindo e é sinalizado na tela.
    type PageResult<T> = { data: T[]; error: { code?: string; message?: string } | null };
    const paged = async <T>(
      build: () => {
        range: (
          from: number,
          to: number,
        ) => PromiseLike<{ data: T[] | null; error: PageResult<T>["error"] }>;
      },
      cap = DASHBOARD_ORDERS_LIMIT,
    ): Promise<PageResult<T>> => {
      const rows: T[] = [];
      for (let from = 0; from < cap; from += 1000) {
        const res = await build().range(from, Math.min(from + 999, cap - 1));
        if (res.error) return { data: rows, error: res.error };
        rows.push(...(res.data ?? []));
        if (!res.data || res.data.length < 1000) break;
      }
      return { data: rows, error: null };
    };
    const loosePaged = paged as <T>(build: () => never, cap?: number) => Promise<PageResult<T>>;

    const [orders, products, statusRows, deliveriesToday, overdue] = await Promise.all([
      paged(() =>
        db
          .from("orders")
          .select("id, status, total, created_at")
          .gte("created_at", fetchFrom.toISOString())
          .order("created_at", { ascending: false })
          .order("id", { ascending: false }),
      ),
      paged(() =>
        db
          .from("products")
          .select("id, name, stock, min_stock")
          .not("stock", "is", null)
          .eq("active", true)
          .order("stock")
          .order("id"),
      ),
      paged(() =>
        db
          .from("orders")
          .select("status, created_at")
          .in("status", [...ACTIVE_ORDER_STATUSES])
          .order("created_at")
          .order("id"),
      ),
      paged(() =>
        db
          .from("orders")
          .select("id, status, delivery_date")
          .eq("delivery_date", today)
          .neq("status", "cancelled")
          .order("id"),
      ),
      paged(() =>
        db
          .from("orders")
          .select("id, status, delivery_date")
          .lt("delivery_date", today)
          .in("status", [...ACTIVE_ORDER_STATUSES])
          .order("id"),
      ),
    ]);
    if (orders.error) dbFail("dashboard", orders.error, "Não foi possível carregar o resumo.");
    if (products.error)
      dbFail("dashboardStock", products.error, "Não foi possível carregar o resumo.");
    const orderRows = orders.data;

    // Itens da semana (topProducts): TODOS os pedidos da semana, em
    // lotes de 400 IDs com paginação — sem o corte antigo de mil IDs.
    const weekIds = orderRows
      .filter((o) => o.status !== "cancelled" && new Date(o.created_at) >= weekStart)
      .map((o) => o.id);
    const items: {
      order_id: string;
      product_id: string;
      product_name: string;
      quantity: number;
    }[] = [];
    for (let i = 0; i < weekIds.length; i += 400) {
      const chunk = weekIds.slice(i, i + 400);
      const res = await paged(
        () =>
          db
            .from("order_items")
            .select("order_id, product_id, product_name, quantity")
            .in("order_id", chunk)
            .order("order_id")
            .order("product_id"),
        100_000,
      );
      if (res.error)
        console.error(
          "[admin] dashboardItems",
          res.error.code ?? "",
          redactForLog(res.error.message ?? ""),
        );
      items.push(...res.data);
      if (res.error) break;
    }

    // Recebido × pendente: payment_transactions (0015) pode não estar
    // aplicada — nesse caso payments=null e o core devolve null+flag,
    // nunca um recebido inventado. Tabela fora dos types gerados:
    // leitura "loose" no mesmo padrão das integrações (Fase 21).
    const confirmedIds = orderRows
      .filter(
        (o) =>
          new Date(o.created_at) >= previousStart &&
          [
            "confirmed",
            "preparing",
            "ready_for_delivery",
            "out_for_delivery",
            "delivered",
          ].includes(o.status),
      )
      .map((o) => o.id);
    let payments: DashboardPaymentRow[] | null = [];
    if (confirmedIds.length) {
      const looseDb = db as unknown as {
        from: (table: string) => {
          select: (columns: string) => {
            in: (
              column: string,
              values: string[],
            ) => {
              order: (column: string) => {
                range: (
                  from: number,
                  to: number,
                ) => PromiseLike<{
                  data: DashboardPaymentRow[] | null;
                  error: { code?: string; message?: string } | null;
                }>;
              };
            };
          };
        };
      };
      const rows: DashboardPaymentRow[] = [];
      for (let i = 0; i < confirmedIds.length; i += 400) {
        const chunk = confirmedIds.slice(i, i + 400);
        const res = await loosePaged<DashboardPaymentRow>(
          (() =>
            looseDb
              .from("payment_transactions")
              .select("order_id, status, amount_cents, refunded_cents, sandbox")
              .in("order_id", chunk)
              .order("order_id")) as never,
          100_000,
        );
        if (res.error) {
          if (!isMissingPaymentTableError(res.error))
            console.error(
              "[admin] dashboardPayments",
              res.error.code ?? "",
              redactForLog(res.error.message ?? ""),
            );
          payments = null;
          break;
        }
        rows.push(...res.data);
      }
      if (payments) payments = rows;
    } else {
      // Sem pedidos confirmados ainda assim é preciso saber se a 0015
      // existe para não afirmar "disponível" sem base: sonda mínima.
      const looseDb = db as unknown as {
        from: (table: string) => {
          select: (columns: string) => {
            limit: (n: number) => PromiseLike<{
              data: unknown[] | null;
              error: { code?: string; message?: string } | null;
            }>;
          };
        };
      };
      const probe = await looseDb.from("payment_transactions").select("id").limit(1);
      if (probe.error) payments = null;
    }

    return buildAdminDashboard({
      days: data.days,
      now,
      orders: orderRows,
      items,
      products: products.data,
      payments,
      deliveriesToday: deliveriesToday.data,
      overdueDeliveries: overdue.data,
      statusRows: statusRows.data,
      ordersTruncated: orderRows.length >= DASHBOARD_ORDERS_LIMIT,
    });
  });

export const listAdminProducts = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertPermission(context.supabase, context.userId, "products.view");
    const [p, c] = await Promise.all([
      context.supabase.from("products").select("*").order("name").limit(5000),
      context.supabase.from("categories").select("*").order("sort_order"),
    ]);
    if (p.error) dbFail("listProducts", p.error, "Não foi possível carregar os produtos.");
    // Fase 17: variações e lojas acompanham a listagem. Antes da migration
    // 0008 as tabelas não existem — devolve vazio (registrado no log) em vez
    // de derrubar o painel de produtos.
    const [v, s] = await Promise.all([
      context.supabase.from("product_variants").select("*").order("name").limit(10000),
      context.supabase.from("stores").select("*").order("name"),
    ]);
    if (v.error)
      console.error(
        "[admin] listVariants",
        v.error.code ?? "",
        redactForLog(v.error.message ?? ""),
      );
    if (s.error)
      console.error("[admin] listStores", s.error.code ?? "", redactForLog(s.error.message ?? ""));
    // Vendidos por produto (pedidos confirmados em diante) para a
    // fila de qualidade priorizar o que o cliente mais compra.
    // Paginado por range/lotes; erro vira soldQtyAvailable=false e a
    // tela ordena só por pendências, sem inventar venda.
    const soldQty: Record<string, number> = {};
    let soldQtyAvailable = true;
    const confirmedIds: string[] = [];
    for (let from = 0; ; from += 1000) {
      const res = await context.supabase
        .from("orders")
        .select("id")
        .in("status", [
          "confirmed",
          "preparing",
          "ready_for_delivery",
          "out_for_delivery",
          "delivered",
        ])
        .order("id")
        .range(from, from + 999);
      if (res.error) {
        soldQtyAvailable = false;
        console.error(
          "[admin] soldQtyOrders",
          res.error.code ?? "",
          redactForLog(res.error.message ?? ""),
        );
        break;
      }
      confirmedIds.push(...(res.data ?? []).map((o) => o.id));
      if (!res.data || res.data.length < 1000) break;
    }
    if (soldQtyAvailable) {
      for (let i = 0; i < confirmedIds.length && soldQtyAvailable; i += 400) {
        const chunk = confirmedIds.slice(i, i + 400);
        for (let from = 0; ; from += 1000) {
          const res = await context.supabase
            .from("order_items")
            .select("product_id, quantity")
            .in("order_id", chunk)
            .order("order_id")
            .order("product_id")
            .range(from, from + 999);
          if (res.error) {
            soldQtyAvailable = false;
            console.error(
              "[admin] soldQtyItems",
              res.error.code ?? "",
              redactForLog(res.error.message ?? ""),
            );
            break;
          }
          for (const item of res.data ?? [])
            soldQty[item.product_id] = (soldQty[item.product_id] ?? 0) + Number(item.quantity);
          if (!res.data || res.data.length < 1000) break;
        }
      }
    }
    return {
      products: p.data ?? [],
      categories: c.data ?? [],
      variants: v.data ?? [],
      stores: s.data ?? [],
      soldQty,
      soldQtyAvailable,
    };
  });

export type ProductInput = Pick<
  Tables<"products">,
  | "id"
  | "name"
  | "brand"
  | "category_slug"
  | "price"
  | "old_price"
  | "unit"
  | "emoji"
  | "image_url"
  | "stock"
  | "active"
  | "featured"
> &
  Partial<
    Pick<
      Tables<"products">,
      | "slug"
      | "sku"
      | "ean"
      | "manufacturer"
      | "subcategory"
      | "short_description"
      | "description"
      | "net_content"
      | "pack_qty"
      | "min_stock"
      | "ingredients"
      | "nutrition"
      | "allergens"
      | "origin"
      | "storage_info"
      | "notes"
      | "images"
      | "related_ids"
      | "status"
      // Fase 17
      | "store_id"
      | "category_name"
      | "weight_value"
      | "weight_unit"
      | "volume_value"
      | "volume_unit"
      | "sale_mode"
      | "price_per_kg"
      | "min_increment_grams"
      | "default_grams"
      | "weight_tolerance_percent"
      | "external_id"
      | "external_source"
      | "sync_version"
      | "synced_at"
    >
  >;

/** Variação gravável pelo painel (sem custo — custo continua privado). */
export type VariantInput = Pick<
  Tables<"product_variants">,
  "id" | "product_id" | "name" | "price"
> &
  Partial<
    Pick<
      Tables<"product_variants">,
      | "store_id"
      | "sku"
      | "ean"
      | "packaging"
      | "size_label"
      | "old_price"
      | "stock"
      | "min_stock"
      | "image_url"
      | "status"
      | "external_id"
      | "external_source"
      | "sync_version"
      | "synced_at"
    >
  >;

/** Marca/configuração da loja gravável pelo painel. */
export type StoreSettingsInput = Pick<Tables<"stores">, "slug" | "name"> &
  Partial<
    Pick<
      Tables<"stores">,
      | "id"
      | "logo_url"
      | "primary_color"
      | "contact_whatsapp"
      | "contact_email"
      | "address"
      | "active"
    >
  > & {
    // 0036 (tipos gerados ainda sem as colunas): pausa de pedidos novos.
    orders_paused?: boolean;
    orders_paused_message?: string | null;
  };

export const saveProduct = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { product: ProductInput; isNew: boolean; variants?: VariantInput[] }) =>
    parseOrThrow(saveProductSchema, d),
  )
  .handler(async ({ data, context }) => {
    await assertPermission(context.supabase, context.userId, "products.edit");
    const existingVariantIds = new Set<string>();
    if (!data.isNew) {
      const { data: existing } = await context.supabase
        .from("products")
        .select("price, old_price, price_per_kg, store_id")
        .eq("id", data.product.id)
        .maybeSingle();
      if (existing) {
        const domains: ("price" | "promo")[] = [];
        if (
          priceChanged(existing.price, data.product.price) ||
          priceChanged(existing.price_per_kg, data.product.price_per_kg)
        )
          domains.push("price");
        if (priceChanged(existing.old_price, data.product.old_price)) domains.push("promo");
        if (data.variants?.length) {
          const { data: existingVariants } = await context.supabase
            .from("product_variants")
            .select("id, price, old_price")
            .eq("product_id", data.product.id);
          const byId = new Map((existingVariants ?? []).map((v) => [v.id, v]));
          for (const v of existingVariants ?? []) existingVariantIds.add(v.id);
          for (const variant of data.variants) {
            const before = byId.get(variant.id);
            if (!before) continue;
            if (priceChanged(before.price, variant.price) && !domains.includes("price"))
              domains.push("price");
            if (priceChanged(before.old_price, variant.old_price) && !domains.includes("promo"))
              domains.push("promo");
          }
        }
        await assertErpAuthorityAllowsPriceEdit(
          context.supabase,
          data.product.store_id ?? existing.store_id,
          domains,
        );
      }
    }
    // Estoque único: edição genérica nunca grava `stock` (aba antiga
    // aberta antes de uma venda não ressuscita saldo). Só produto NOVO
    // usa stock como estoque inicial (trigger cria saldo + abertura).
    const { stock: _ignoredStock, ...productWithoutStock } = data.product;
    const row = {
      ...(data.isNew ? data.product : productWithoutStock),
      ...(data.product.slug ? {} : data.isNew ? { slug: data.product.id.toLowerCase() } : {}),
      ...(data.product.images ? { image_url: data.product.images[0] ?? null } : {}),
      emoji: data.product.emoji || "🛒",
      image_url: data.product.images
        ? (data.product.images[0] ?? null)
        : data.product.image_url || null,
    };
    const cleanRow = Object.fromEntries(
      Object.entries(row).filter(([, value]) => value !== undefined),
    ) as TablesInsert<"products">;
    const q = data.isNew
      ? context.supabase.from("products").insert(cleanRow)
      : context.supabase.from("products").update(cleanRow).eq("id", row.id);
    const { error } = await q;
    if (error)
      dbFail(
        "saveProduct",
        error,
        error.code === "23505"
          ? "Já existe um produto com esse código, SKU ou identidade externa."
          : error.code === "23503"
            ? "Departamento ou loja inexistente."
            : "Não foi possível salvar o produto.",
      );
    // Variações embutidas: lista completa do produto (grava as enviadas,
    // apaga as que saíram). Ausente = não toca nas variações.
    if (data.variants !== undefined) {
      const seen = new Set<string>();
      for (const variant of data.variants) {
        if (seen.has(variant.id)) throw new Error("Variação duplicada na lista.");
        seen.add(variant.id);
      }
      // Variação existente: edição sem `stock` (saldo único). Variação
      // nova: stock é estoque inicial (saldo + movimento de abertura).
      const toRow = (variant: (typeof data.variants)[number], keepStock: boolean) => {
        const { stock: _variantStock, ...withoutStock } = variant;
        return Object.fromEntries(
          Object.entries({
            ...(keepStock ? variant : withoutStock),
            product_id: row.id,
            store_id: variant.store_id ?? data.product.store_id ?? null,
          }).filter(([, value]) => value !== undefined),
        ) as TablesInsert<"product_variants">;
      };
      const newVariants = data.variants.filter((v) => !existingVariantIds.has(v.id));
      const keptVariants = data.variants.filter((v) => existingVariantIds.has(v.id));
      if (newVariants.length) {
        const ins = await context.supabase
          .from("product_variants")
          .insert(newVariants.map((v) => toRow(v, true)));
        if (ins.error)
          dbFail(
            "saveProductVariants",
            ins.error,
            ins.error.code === "23505"
              ? "Já existe uma variação com esse código, SKU ou EAN nesta loja."
              : "Produto salvo, mas não foi possível salvar as variações.",
          );
      }
      for (const variant of keptVariants) {
        const up = await context.supabase
          .from("product_variants")
          .update(toRow(variant, false))
          .eq("id", variant.id)
          .eq("product_id", row.id);
        if (up.error)
          dbFail(
            "saveProductVariants",
            up.error,
            up.error.code === "23505"
              ? "Já existe uma variação com esse código, SKU ou EAN nesta loja."
              : "Produto salvo, mas não foi possível salvar as variações.",
          );
      }
      let del = context.supabase.from("product_variants").delete().eq("product_id", row.id);
      if (seen.size) del = del.not("id", "in", `(${[...seen].join(",")})`);
      const removed = await del;
      if (removed.error)
        dbFail(
          "saveProductVariantsDelete",
          removed.error,
          "Produto salvo, mas não foi possível remover variações antigas.",
        );
    }
    return { ok: true };
  });

export const saveCategory = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (d: {
      slug: string;
      name: string;
      emoji: string;
      sort_order: number;
      store_id?: string | null;
      isNew: boolean;
    }) => parseOrThrow(saveCategorySchema, d),
  )
  .handler(async ({ data, context }) => {
    await assertPermission(context.supabase, context.userId, "categories.edit");
    const { isNew, store_id, ...rest } = data;
    const row = { ...rest, ...(store_id !== undefined ? { store_id } : {}) };
    const { error } = isNew
      ? await context.supabase.from("categories").insert(row)
      : await context.supabase.from("categories").update(row).eq("slug", row.slug);
    if (error)
      dbFail(
        "saveCategory",
        error,
        error.code === "23505"
          ? "Já existe um departamento com esse código."
          : "Não foi possível salvar o departamento.",
      );
    return { ok: true };
  });

export const listAdminOrders = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { status?: string; from?: string; to?: string }) =>
    parseOrThrow(listOrdersSchema, d),
  )
  .handler(async ({ data, context }) => {
    await assertPermission(context.supabase, context.userId, "orders.view");
    let q = context.supabase
      .from("orders")
      .select(
        "id, order_number, customer_name, delivery_date, delivery_slot, total, status, created_at",
      )
      .order("created_at", { ascending: false })
      .limit(300);
    if (data.status) q = q.eq("status", data.status);
    if (data.from) q = q.gte("delivery_date", data.from);
    if (data.to) q = q.lte("delivery_date", data.to);
    const { data: rows, error } = await q;
    if (error) dbFail("listOrders", error, "Não foi possível carregar os pedidos.");
    return rows ?? [];
  });

export const getAdminOrder = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { id: string }) => parseOrThrow(orderIdSchema, d))
  .handler(async ({ data, context }) => {
    await assertPermission(context.supabase, context.userId, "orders.view");
    const [o, i, n] = await Promise.all([
      context.supabase
        .from("orders")
        .select(
          "id, order_number, store_id, user_id, customer_name, customer_phone, delivery_address, delivery_date, delivery_slot, delivery_fee, discount, subtotal, total, status, operational_status, payment_method, notes, fulfillment_type, delivery_instructions, substitution_preference, priority, assigned_to, ops_version, delivered_at, created_at, updated_at",
        )
        .eq("id", data.id)
        .single(),
      context.supabase.from("order_items").select("*").eq("order_id", data.id),
      context.supabase
        .from("order_internal_notes")
        .select("notes")
        .eq("order_id", data.id)
        .maybeSingle(),
    ]);
    if (o.error) dbFail("getOrder", o.error, "Pedido não encontrado.");
    return { order: o.data, items: i.data ?? [], internalNotes: n.data?.notes ?? "" };
  });

export const updateAdminOrder = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { id: string; status?: string; internal_notes?: string }) =>
    parseOrThrow(updateOrderSchema, d),
  )
  .handler(async ({ data, context }) => {
    await assertPermission(context.supabase, context.userId, "orders.edit");
    if (data.internal_notes !== undefined) {
      const notes = data.internal_notes.trim();
      const r = notes
        ? await context.supabase.from("order_internal_notes").upsert({
            order_id: data.id,
            notes,
            updated_by: context.userId,
            updated_at: new Date().toISOString(),
          })
        : await context.supabase.from("order_internal_notes").delete().eq("order_id", data.id);
      if (r.error) dbFail("orderNotes", r.error, "Não foi possível salvar as notas.");
    }
    if (!data.status) return { ok: true };
    const { error } = await context.supabase
      .from("orders")
      .update({ status: data.status, updated_at: new Date().toISOString() })
      .eq("id", data.id);
    if (error)
      dbFail(
        "orderStatus",
        error,
        error.message.includes("Transição")
          ? "Essa mudança de status não é permitida."
          : "Não foi possível atualizar o pedido.",
      );
    return { ok: true };
  });

/**
 * Importação CSV transacional (0037, modo integral): um lote único
 * validado por inteiro no PostgreSQL — falha em qualquer linha
 * reverte tudo e o lote falho fica no histórico. Sem a migration,
 * recusa honestamente em vez de voltar ao insert+upsert parcial.
 */
export const importAdminProducts = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { text: string; fileName?: string }) => {
    if (typeof d?.text !== "string" || d.text.length > 2_000_000)
      throw new Error("CSV excede o limite de 2 MB.");
    return {
      text: d.text,
      fileName: typeof d.fileName === "string" ? d.fileName.slice(0, 200) : undefined,
    };
  })
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "products.edit");
    const existing: Tables<"products">[] = [];
    for (let offset = 0; ;) {
      const { data: rows, error } = await context.supabase
        .from("products")
        .select("*")
        .order("id")
        .range(offset, offset + 499);
      if (error) dbFail("import_read", error, "Não foi possível validar o catálogo.");
      if (!rows?.length) break;
      existing.push(...rows);
      offset += rows.length;
    }
    const { previewCSV } = await import("@/lib/product-csv");
    const preview = previewCSV(data.text, existing);
    if (preview.errors.length) throw new Error(preview.errors.slice(0, 10).join("\n"));
    if (!preview.products.length) throw new Error("CSV sem produtos.");
    // Importação também é edição de preço/promoção (Fase 21).
    const existingById = new Map(existing.map((p) => [p.id, p]));
    const importDomains = new Map<string | null, Set<"price" | "promo">>();
    for (const product of preview.products) {
      const before = existingById.get(product.id);
      if (!before) continue;
      const domains = importDomains.get(before.store_id) ?? new Set<"price" | "promo">();
      if (priceChanged(before.price, product.price)) domains.add("price");
      if (priceChanged(before.old_price, product.old_price)) domains.add("promo");
      if (domains.size) importDomains.set(before.store_id, domains);
    }
    for (const [storeId, domains] of importDomains) {
      await assertErpAuthorityAllowsPriceEdit(context.supabase, storeId, [...domains]);
    }
    // Lote único transacional no banco: existente sem stock (a RPC
    // descarta e avisa), novo com estoque inicial, histórico do lote
    // (sucesso ou falha) e rollback integral em qualquer erro.
    const { data: result, error } = await looseRpc(context.supabase).rpc("import_products_csv", {
      _rows: preview.products,
      _ignored_columns: preview.ignoredColumns,
      _warnings: preview.warnings,
      _file_name: data.fileName ?? null,
      _checksum: null,
    });
    if (error) {
      if (isMissingRpcError(error))
        throw new Error(
          "Importação transacional requer a migration 0037, ainda não aplicada neste ambiente. Nenhum produto foi gravado.",
        );
      dbFail(
        "import_write",
        error,
        "Importação não realizada: verifique códigos únicos e departamentos.",
      );
    }
    const batch = result as {
      ok?: boolean;
      batch_id?: string;
      created?: number;
      updated?: number;
      warnings?: string[];
      ignored_columns?: string[];
      errors?: string[];
    } | null;
    if (!batch?.ok)
      throw new Error(
        (batch?.errors?.slice(0, 10).join("\n") ||
          "Importação não realizada: nenhum produto do lote foi gravado.") +
          (batch?.batch_id ? ` (lote ${batch.batch_id})` : ""),
      );
    return {
      count: preview.products.length,
      created: batch.created ?? 0,
      updated: batch.updated ?? 0,
      batchId: batch.batch_id ?? null,
      mode: "integral" as const,
      ignoredColumns: batch.ignored_columns ?? preview.ignoredColumns,
      warnings: batch.warnings ?? preview.warnings,
    };
  });

/** Histórico de lotes de importação CSV (sucesso e falha). */
export const listProductImportBatches = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d?: { page?: number; pageSize?: number }) =>
    parseOrThrow(importHistorySchema, d ?? {}),
  )
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "products.view");
    const from = (data.page - 1) * data.pageSize;
    const {
      data: rows,
      error,
      count,
    } = await (
      context.supabase as unknown as {
        from: (t: string) => {
          select: (
            c: string,
            o: { count: string },
          ) => {
            order: (
              c: string,
              o: { ascending: boolean },
            ) => {
              range: (
                a: number,
                b: number,
              ) => PromiseLike<{
                data: { [key: string]: Json }[] | null;
                error: { code?: string; message?: string } | null;
                count: number | null;
              }>;
            };
          };
        };
      }
    )
      .from("product_import_batches")
      .select("*", { count: "exact" })
      .order("created_at", { ascending: false })
      .range(from, from + data.pageSize - 1);
    if (error)
      dbFail("importHistory", error, "Histórico de importações requer a migration 0037 aplicada.");
    return {
      rows: rows ?? [],
      total: count ?? 0,
      page: data.page,
      pageSize: data.pageSize,
    };
  });

export const bulkProductStatus = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { ids: string[]; status: "active" | "inactive" | "archived" }) => {
    if (
      !Array.isArray(d?.ids) ||
      !d.ids.length ||
      d.ids.length > 500 ||
      d.ids.some((id) => typeof id !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) ||
      !["active", "inactive", "archived"].includes(d.status)
    )
      throw new Error("Seleção inválida.");
    return d;
  })
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "products.edit");
    const { error } = await context.supabase
      .from("products")
      .update({ status: data.status, active: data.status === "active" })
      .in("id", data.ids);
    if (error) dbFail("bulk_status", error, "Não foi possível atualizar a seleção.");
    return { ok: true };
  });

/** Variações de um produto (painel). */
export const listProductVariants = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { product_id: string }) => parseOrThrow(listVariantsSchema, d))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "products.view");
    const { data: rows, error } = await context.supabase
      .from("product_variants")
      .select("*")
      .eq("product_id", data.product_id)
      .order("name");
    if (error) dbFail("listVariants", error, "Não foi possível carregar as variações.");
    return rows ?? [];
  });

export const saveProductVariant = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { variant: VariantInput; isNew: boolean }) =>
    parseOrThrow(saveVariantSchema, d),
  )
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "products.edit");
    // A variação herda a loja do produto quando não informada, e o produto
    // precisa existir (a FK também garante; aqui a mensagem é clara).
    const { data: product, error: productError } = await context.supabase
      .from("products")
      .select("id, store_id")
      .eq("id", data.variant.product_id)
      .maybeSingle();
    if (productError)
      dbFail("saveVariantProduct", productError, "Não foi possível salvar a variação.");
    if (!product) throw new Error("Produto inexistente para esta variação.");
    if (!data.isNew) {
      const { data: existingVariant } = await context.supabase
        .from("product_variants")
        .select("price, old_price")
        .eq("id", data.variant.id)
        .maybeSingle();
      if (existingVariant) {
        const domains: ("price" | "promo")[] = [];
        if (priceChanged(existingVariant.price, data.variant.price)) domains.push("price");
        if (priceChanged(existingVariant.old_price, data.variant.old_price)) domains.push("promo");
        await assertErpAuthorityAllowsPriceEdit(
          context.supabase,
          data.variant.store_id ?? product.store_id,
          domains,
        );
      }
    }
    // Edição de variação existente nunca grava stock (saldo único);
    // variação nova usa stock como estoque inicial.
    const { stock: _ignoredVariantStock, ...variantWithoutStock } = data.variant;
    const row = Object.fromEntries(
      Object.entries({
        ...(data.isNew ? data.variant : variantWithoutStock),
        store_id: data.variant.store_id ?? product.store_id ?? null,
      }).filter(([, value]) => value !== undefined),
    ) as TablesInsert<"product_variants">;
    const { error } = data.isNew
      ? await context.supabase.from("product_variants").insert(row)
      : await context.supabase.from("product_variants").update(row).eq("id", row.id);
    if (error)
      dbFail(
        "saveVariant",
        error,
        error.code === "23505"
          ? "Já existe uma variação com esse código, SKU ou EAN nesta loja."
          : error.code === "23503"
            ? "Produto ou loja inexistente."
            : "Não foi possível salvar a variação.",
      );
    return { ok: true };
  });

export const deleteProductVariant = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { id: string }) => parseOrThrow(deleteVariantSchema, d))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "products.delete");
    const { error } = await context.supabase.from("product_variants").delete().eq("id", data.id);
    if (error) dbFail("deleteVariant", error, "Não foi possível apagar a variação.");
    return { ok: true };
  });

/**
 * Duplica um produto de forma controlada: copia cadastro e variações, mas
 * NÃO copia SKU, EAN, identidade externa nem custo (product_costs), e a
 * cópia nasce inativa para revisão antes de ir para a vitrine.
 */
export const duplicateProduct = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { source_id: string; new_id: string; new_name?: string }) =>
    parseOrThrow(duplicateProductSchema, d),
  )
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "products.create");
    const db = context.supabase;
    const { data: source, error: sourceError } = await db
      .from("products")
      .select("*")
      .eq("id", data.source_id)
      .maybeSingle();
    if (sourceError) dbFail("duplicateRead", sourceError, "Não foi possível duplicar o produto.");
    if (!source) throw new Error("Produto original não encontrado.");
    const {
      created_at: _createdAt,
      updated_at: _updatedAt,
      sku: _sku,
      ean: _ean,
      external_id: _externalId,
      synced_at: _syncedAt,
      ...rest
    } = source;
    const copy: TablesInsert<"products"> = {
      ...rest,
      id: data.new_id,
      name: (data.new_name ?? `${source.name} (cópia)`).slice(0, 160),
      slug: data.new_id.toLowerCase(),
      sku: null,
      ean: null,
      external_id: null,
      sync_version: 0,
      synced_at: null,
      // Cópia não herda saldo: nasce com estoque desconhecido até
      // contagem/ajuste (duplicar cadastro não duplica mercadoria).
      stock: null,
      status: "inactive",
      active: false,
    };
    const { error } = await db.from("products").insert(copy);
    if (error)
      dbFail(
        "duplicateWrite",
        error,
        error.code === "23505"
          ? "Já existe um produto com esse código."
          : "Não foi possível duplicar o produto.",
      );
    const { data: variants } = await db
      .from("product_variants")
      .select("*")
      .eq("product_id", data.source_id);
    if (variants?.length) {
      const rows = variants.map((v) => {
        const {
          created_at: _c,
          updated_at: _u,
          sku: _s,
          ean: _e,
          external_id: _x,
          synced_at: _y,
          ...vRest
        } = v;
        return {
          ...vRest,
          id: `${data.new_id}-${v.id}`.slice(0, 80),
          product_id: data.new_id,
          sku: null,
          ean: null,
          external_id: null,
          sync_version: 0,
          synced_at: null,
          stock: null,
          status: "inactive",
        } as TablesInsert<"product_variants">;
      });
      const up = await db.from("product_variants").insert(rows);
      if (up.error)
        dbFail(
          "duplicateVariants",
          up.error,
          "Produto duplicado, mas as variações não foram copiadas.",
        );
    }
    return { ok: true, id: data.new_id };
  });

/**
 * Edição em lote de campos seguros (status, departamento, ajuste
 * percentual de preço; estoque nunca — saldo único, ver schema).
 * Preço percentual lê os preços atuais no
 * servidor e grava linha a linha arredondando a centavos; se o novo preço
 * alcançar o preço "de", a promoção é limpa. Não é atômico entre linhas.
 */
export const bulkEditProducts = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (d: {
      ids: string[];
      status?: "active" | "inactive" | "archived";
      category_slug?: string;
      stock?: number | null;
      price_adjust_percent?: number;
    }) => parseOrThrow(bulkEditProductsSchema, d),
  )
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "products.edit");
    const db = context.supabase;
    const ids = [...new Set(data.ids)];
    const patch: TablesUpdate<"products"> = {};
    if (data.status !== undefined) {
      patch.status = data.status;
      patch.active = data.status === "active";
    }
    if (data.category_slug !== undefined) {
      const { data: category, error: categoryError } = await db
        .from("categories")
        .select("slug, name")
        .eq("slug", data.category_slug)
        .maybeSingle();
      if (categoryError)
        dbFail("bulkCategory", categoryError, "Não foi possível atualizar a seleção.");
      if (!category) throw new Error("Departamento inexistente.");
      patch.category_slug = category.slug;
      patch.category_name = category.name;
    }
    if (Object.keys(patch).length) {
      const { error } = await db.from("products").update(patch).in("id", ids);
      if (error) dbFail("bulkEdit", error, "Não foi possível atualizar a seleção.");
    }
    if (data.price_adjust_percent !== undefined) {
      const factor = 1 + data.price_adjust_percent / 100;
      const { data: rows, error: readError } = await db
        .from("products")
        .select("id, price, old_price, price_per_kg, store_id")
        .in("id", ids);
      if (readError) dbFail("bulkPriceRead", readError, "Não foi possível ajustar os preços.");
      for (const storeId of new Set((rows ?? []).map((row) => row.store_id))) {
        await assertErpAuthorityAllowsPriceEdit(db, storeId, ["price"]);
      }
      const round2 = (n: number) => Math.round(n * 100) / 100;
      for (const row of rows ?? []) {
        const price = Math.max(0.01, round2(Number(row.price) * factor));
        const update: TablesUpdate<"products"> = { price };
        if (row.old_price != null && Number(row.old_price) <= price) update.old_price = null;
        if (row.price_per_kg != null)
          update.price_per_kg = Math.max(0.01, round2(Number(row.price_per_kg) * factor));
        const { error } = await db.from("products").update(update).eq("id", row.id);
        if (error)
          dbFail("bulkPriceWrite", error, "Ajuste de preço interrompido: verifique a seleção.");
      }
    }
    return { ok: true, count: ids.length };
  });

/** Lojas do painel (todas, inclusive inativas). */
export const listStores = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertPermission(context.supabase, context.userId, "settings.view");
    const { data, error } = await context.supabase.from("stores").select("*").order("name");
    if (error) dbFail("listStores", error, "Não foi possível carregar as lojas.");
    return data ?? [];
  });

/** Configuração/marca de uma loja (padrão: slug vigente, Mercado Matos). */
export const getStoreSettings = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { slug?: string }) => parseOrThrow(getStoreSettingsSchema, d ?? {}))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "settings.view");
    const { data: store, error } = await context.supabase
      .from("stores")
      .select("*")
      .eq("slug", data.slug ?? STORE_SLUG)
      .maybeSingle();
    if (error) dbFail("getStoreSettings", error, "Não foi possível carregar a loja.");
    return store;
  });

/** Salva a marca/configuração da loja (cria se o slug ainda não existir). */
export const saveStoreSettings = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: StoreSettingsInput) => parseOrThrow(storeSettingsSchema, d))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "settings.edit");
    const { orders_paused, orders_paused_message, ...branding } = data;
    const row = Object.fromEntries(
      Object.entries(branding).filter(([, value]) => value !== undefined),
    ) as TablesInsert<"stores">;
    const { data: saved, error } = await context.supabase
      .from("stores")
      .upsert(row, { onConflict: row.id ? "id" : "slug" })
      .select("*")
      .single();
    if (error)
      dbFail(
        "saveStoreSettings",
        error,
        error.code === "23505"
          ? "Já existe uma loja com esse slug."
          : "Não foi possível salvar a loja.",
      );
    // Pausa pelo caminho antigo também gera histórico (0037): estado
    // fechado/aberto via RPC. Pré-0037, grava o booleano da 0036.
    if (orders_paused !== undefined && saved?.id) {
      const { error: rpcError } = await looseRpc(context.supabase).rpc(
        "set_store_operation_state",
        {
          _store_id: saved.id,
          _state: orders_paused ? "temporarily_closed" : "open",
          _reason: orders_paused ? "Pausa pelo painel da loja" : "Reabertura pelo painel da loja",
          _public_message: orders_paused
            ? (orders_paused_message ?? "A loja está temporariamente sem aceitar pedidos novos.")
            : null,
          _expected_return_at: null,
          _auto_reopen_at: null,
          _responsible_id: context.userId,
          _responsible_name: null,
        },
      );
      if (rpcError) {
        if (!isMissingRpcError(rpcError))
          dbFail("saveStorePause", rpcError, "Não foi possível pausar/reabrir a loja.");
        const { error: legacyError } = await (
          context.supabase as unknown as {
            from: (t: string) => {
              update: (v: Record<string, unknown>) => {
                eq: (
                  c: string,
                  v: string,
                ) => PromiseLike<{
                  error: { code?: string; message?: string } | null;
                }>;
              };
            };
          }
        )
          .from("stores")
          .update({
            orders_paused,
            orders_paused_message: orders_paused_message ?? null,
          })
          .eq("id", saved.id);
        if (legacyError)
          dbFail("saveStorePauseLegacy", legacyError, "Não foi possível pausar/reabrir a loja.");
      }
    }
    return saved;
  });

/**
 * Registra peso real separado. Sem `approved` (fluxo do painel de
 * separação), diferença de preço fica pendente de aprovação DO
 * CLIENTE na RPC — o operador nunca aprova pelo cliente aqui.
 * `approval_required` (retorno ok=false ou exceção, conforme a RPC)
 * é estado pendente, não erro: devolvido como status "pending".
 */
export const registerActualWeight = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { item_id: string; actual_grams: number; approved?: boolean | null }) =>
    parseOrThrow(registerActualWeightSchema, d),
  )
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "orders.edit");
    const { data: result, error } = await context.supabase.rpc(
      "register_order_item_actual_weight",
      {
        _item_id: data.item_id,
        _actual_grams: data.actual_grams,
        _approved: data.approved ?? null,
      },
    );
    if (error) {
      const message = error.message ?? "";
      if (message.includes("approval_required") || message.includes("weight_approval_pending"))
        return { ok: false, error: "approval_required", status: "pending" };
      if (message.includes("forbidden"))
        dbFail("actualWeight", error, "Acesso restrito a administradores.");
      if (message.includes("invalid_weight"))
        dbFail("actualWeight", error, "Peso real inválido: informe as gramas separadas.");
      if (message.includes("weight_registration_closed"))
        dbFail(
          "actualWeight",
          error,
          "Peso real não pode mais ser registrado neste estado do pedido (conferido ou já pago).",
        );
      if (message.includes("weight_item_not_found"))
        dbFail("actualWeight", error, "Item de peso não encontrado neste pedido.");
      dbFail("actualWeight", error, "Não foi possível registrar o peso real.");
    }
    return result;
  });

// ---------------------------------------------------------------------------
// Fase 24 (0037) — paginação administrativa no servidor.
// Busca/filtros/total/ordenação no banco; exportAll devolve o
// conjunto filtrado inteiro até o teto de exportação, com
// `truncated` honesto se passar dele. Sem a migration, erro claro
// (nunca lista truncada disfarçada de completa).
// ---------------------------------------------------------------------------
export type AdminPageRow = { [key: string]: Json };
export type AdminPageResult<Row = AdminPageRow> = {
  rows: Row[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  truncated: boolean;
};
const ADMIN_EXPORT_LIMIT = 20000;

async function adminPageRpc(
  db: Db,
  fn: string,
  args: Record<string, unknown>,
  page: number,
  pageSize: number,
  exportAll: boolean,
): Promise<AdminPageResult> {
  const { data, error } = await looseRpc(db).rpc(fn, {
    ...args,
    _limit: exportAll ? ADMIN_EXPORT_LIMIT : pageSize,
    _offset: exportAll ? 0 : (page - 1) * pageSize,
  });
  if (error) {
    if (isMissingRpcError(error))
      throw new Error(
        "Paginação administrativa requer a migration 0037, ainda não aplicada neste ambiente.",
      );
    dbFail(fn, error, "Não foi possível carregar a listagem.");
  }
  const result = (data ?? {}) as {
    rows?: AdminPageRow[];
    total?: number;
    truncated?: boolean;
  };
  const total = Number(result.total ?? 0);
  return {
    rows: result.rows ?? [],
    total,
    page: exportAll ? 1 : page,
    pageSize: exportAll ? ADMIN_EXPORT_LIMIT : pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
    truncated: result.truncated === true,
  };
}

export const listAdminProductsPage = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d?: Record<string, unknown>) => parseOrThrow(adminProductsPageSchema, d ?? {}))
  .handler(async ({ context, data }): Promise<AdminPageResult> => {
    await assertPermission(context.supabase, context.userId, "products.view");
    return adminPageRpc(
      context.supabase,
      "admin_products_page",
      {
        _q: data.q,
        _category_slug: data.categorySlug ?? null,
        _status: data.status ?? null,
        _stock_state: data.stockState ?? null,
        _sort: data.sort,
      },
      data.page,
      data.pageSize,
      data.exportAll,
    );
  });

export const listAdminVariantsPage = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d?: Record<string, unknown>) => parseOrThrow(adminVariantsPageSchema, d ?? {}))
  .handler(async ({ context, data }): Promise<AdminPageResult> => {
    await assertPermission(context.supabase, context.userId, "products.view");
    return adminPageRpc(
      context.supabase,
      "admin_variants_page",
      {
        _q: data.q,
        _product_id: data.productId ?? null,
        _status: data.status ?? null,
        _stock_state: data.stockState ?? null,
        _sort: data.sort,
      },
      data.page,
      data.pageSize,
      data.exportAll,
    );
  });

export const listAdminOrdersPage = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d?: Record<string, unknown>) => parseOrThrow(adminOrdersPageSchema, d ?? {}))
  .handler(async ({ context, data }): Promise<AdminPageResult> => {
    await assertPermission(context.supabase, context.userId, "orders.view");
    return adminPageRpc(
      context.supabase,
      "admin_orders_page",
      {
        _q: data.q,
        _status: data.status || null,
        _from: data.from || null,
        _to: data.to || null,
        _sort: data.sort,
      },
      data.page,
      data.pageSize,
      data.exportAll,
    );
  });

// ---------------------------------------------------------------------------
// Fase 24 (0037) — pausa/estado operacional da loja + histórico.
// ---------------------------------------------------------------------------
export type StoreOperationStatus = {
  store_id: string;
  state: "open" | "restricted" | "temporarily_closed" | "maintenance";
  stored_state: string;
  accepts_orders: boolean;
  public_message: string | null;
  expected_return_at: string | null;
  auto_reopen_at: string | null;
  responsible_name: string | null;
  paused_at: string | null;
  changed?: boolean;
  reason?: string | null;
};

export const getStoreOperation = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { storeId: string }) => {
    if (!/^[0-9a-f-]{36}$/i.test(d?.storeId ?? "")) throw new Error("Loja inválida.");
    return d;
  })
  .handler(async ({ context, data }): Promise<StoreOperationStatus> => {
    await assertPermission(context.supabase, context.userId, "settings.view");
    const { data: result, error } = await looseRpc(context.supabase).rpc("store_operation_status", {
      _store_id: data.storeId,
    });
    if (error || !result)
      dbFail("storeOperation", error ?? {}, "Estado da loja requer a migration 0037 aplicada.");
    return result as StoreOperationStatus;
  });

export const setStoreOperation = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: Record<string, unknown>) => parseOrThrow(storeOperationStateSchema, d))
  .handler(async ({ context, data }): Promise<StoreOperationStatus> => {
    await assertPermission(context.supabase, context.userId, "settings.edit");
    const { data: result, error } = await looseRpc(context.supabase).rpc(
      "set_store_operation_state",
      {
        _store_id: data.storeId,
        _state: data.state,
        _reason: data.reason ?? null,
        _public_message: data.publicMessage ?? null,
        _expected_return_at: data.expectedReturnAt ?? null,
        _auto_reopen_at: data.autoReopenAt ?? null,
        _responsible_id: data.responsibleId ?? null,
        _responsible_name: data.responsibleName ?? null,
      },
    );
    if (error) {
      if (isMissingRpcError(error))
        throw new Error(
          "Pausa completa da loja requer a migration 0037, ainda não aplicada neste ambiente.",
        );
      const message = error.message ?? "";
      if (message.includes("store_operation_invalid"))
        throw new Error(
          message.replace(/^.*store_operation_invalid:\s*/, "") || "Dados da pausa inválidos.",
        );
      dbFail("setStoreOperation", error, "Não foi possível alterar o estado da loja.");
    }
    return result as StoreOperationStatus;
  });

export const listStoreOperationHistory = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: Record<string, unknown>) => parseOrThrow(storeOperationHistorySchema, d))
  .handler(async ({ context, data }) => {
    await assertPermission(context.supabase, context.userId, "settings.view");
    const from = (data.page - 1) * data.pageSize;
    const {
      data: rows,
      error,
      count,
    } = await (
      context.supabase as unknown as {
        from: (t: string) => {
          select: (
            c: string,
            o: { count: string },
          ) => {
            eq: (
              c: string,
              v: string,
            ) => {
              order: (
                c: string,
                o: { ascending: boolean },
              ) => {
                range: (
                  a: number,
                  b: number,
                ) => PromiseLike<{
                  data: { [key: string]: Json }[] | null;
                  error: { code?: string; message?: string } | null;
                  count: number | null;
                }>;
              };
            };
          };
        };
      }
    )
      .from("store_operation_history")
      .select("*", { count: "exact" })
      .eq("store_id", data.storeId)
      .order("created_at", { ascending: false })
      .range(from, from + data.pageSize - 1);
    if (error)
      dbFail("storeOperationHistory", error, "Histórico da loja requer a migration 0037 aplicada.");
    return {
      rows: rows ?? [],
      total: count ?? 0,
      page: data.page,
      pageSize: data.pageSize,
    };
  });

/** Materializa reaberturas automáticas vencidas (painel/cron). */
export const reopenExpiredStorePauses = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    await assertPermission(context.supabase, context.userId, "settings.edit");
    const { data, error } = await looseRpc(context.supabase).rpc("reopen_expired_store_pauses");
    if (error)
      dbFail(
        "reopenExpiredStorePauses",
        error,
        "Reabertura automática requer a migration 0037 aplicada.",
      );
    return { reopened: Number(data ?? 0) };
  });
