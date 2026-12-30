import { redactForLog } from "@/lib/security-core";
import { createServerFn } from "@tanstack/react-start";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import type { Category, Product, ProductVariant, StoreBranding } from "@/data/products";
import type { DeliveryConfig } from "@/lib/delivery";
import { STORE_SLUG } from "@/config/store";
import { resolveSingleStoreId, storeScopeOr } from "@/lib/store-resolver";
import {
  commercialStock,
  mapCatalogProduct,
  mapStoreBranding,
  mapVariant,
  type CatalogProductRow,
} from "@/lib/catalog-map";

/** `error` = o servidor de dados não respondeu; a loja mostra um aviso em vez de quebrar. */
export type Catalog = {
  products: Product[];
  categories: Category[];
  delivery?: DeliveryConfig;
  /** Marca da loja padrão (Fase 17); ausente antes da migration 0008. */
  store?: StoreBranding;
  error?: true;
  /** Fase 37: true quando `products` são só destaques (root leve). */
  light?: true;
  /** Contagem real de produtos ativos por categoria (RPC 0029; ausente sem ela). */
  categoryCounts?: Record<string, number>;
};

/**
 * Loja padrão desta vitrine enquanto não há resolução por domínio/slug.
 * É o slug vigente (Mercado Matos desde a 0028, via `STORE_SLUG`): o
 * antigo `nexxa-ecommerce` não encontrava o registro em `stores` e a
 * personalização do banco nunca chegava à vitrine/admin.
 */
export const DEFAULT_STORE_SLUG = STORE_SLUG;

export const PRODUCT_SELECT_LEGACY =
  "id, name, brand, category_slug, price, old_price, unit, emoji, image_url, gluten_free, lactose_free, vegan, organic, high_protein, stock, slug, images, manufacturer, subcategory, short_description, description, net_content, pack_qty, ingredients, nutrition, allergens, origin, storage_info, notes, related_ids, updated_at";
export const PRODUCT_SELECT_FASE17 =
  PRODUCT_SELECT_LEGACY +
  ", store_id, category_name, sku, ean, sale_mode, price_per_kg, min_increment_grams, default_grams, weight_tolerance_percent, weight_value, weight_unit, volume_value, volume_unit, external_id";

/**
 * Cliente público (chave publicável, sem sessão) do catálogo/busca.
 * Exportado para `search.functions.ts` reutilizar a mesma configuração
 * (inclusive o ajuste de Authorization da chave `sb_`) sem duplicar.
 * Só deve ser chamado dentro de handlers de server function.
 */
export function publicDb() {
  const url = process.env["SUPABASE_URL"];
  const key = process.env["SUPABASE_PUBLISHABLE_KEY"];
  if (!url || !key) throw new Error("Catálogo indisponível: servidor não configurado.");

  const db = createClient<Database>(url, key, {
    auth: { storage: undefined, persistSession: false, autoRefreshToken: false },
    global: {
      fetch: (input, init) => {
        const h = new Headers(init?.headers);
        if (key.startsWith("sb_") && h.get("Authorization") === `Bearer ${key}`)
          h.delete("Authorization");
        h.set("apikey", key);
        return fetch(input, { ...init, headers: h });
      },
    },
  });

  return db;
}

type AvailabilityRow = {
  product_id: string;
  variant_id: string | null;
  available_qty: number | string | null;
  stock_state: string;
  availability_updated_at: string | null;
};

/**
 * Disponibilidade comercial do servidor (0037): sobrescreve o cache
 * físico (products.stock) pelo disponível real físico − reservado −
 * bloqueado, em produto e variações. Sem a migration a RPC não
 * existe: registra e mantém o legado (a correção vale após aplicar
 * a 0037 — nunca fingir disponibilidade que o banco não calculou).
 */
export async function applyCommercialAvailability(
  db: ReturnType<typeof publicDb>,
  products: Product[],
): Promise<void> {
  const ids = [...new Set(products.map((p) => p.id))];
  if (!ids.length) return;
  const byKey = new Map<string, AvailabilityRow>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const { data, error } = await (
      db as unknown as {
        rpc: (
          fn: string,
          args: Record<string, unknown>,
        ) => Promise<{ data: AvailabilityRow[] | null; error: unknown }>;
      }
    ).rpc("catalog_availability", { _product_ids: chunk });
    if (error || !data) {
      console.error("catalog_availability", redactForLog(error));
      return;
    }
    for (const row of data) byKey.set(`${row.product_id}|${row.variant_id ?? ""}`, row);
  }
  for (const product of products) {
    const row = byKey.get(`${product.id}|`);
    if (row) Object.assign(product, commercialStock(row));
    for (const variant of product.variants ?? []) {
      const vRow = byKey.get(`${product.id}|${variant.id}`);
      if (vRow) Object.assign(variant, commercialStock(vRow));
    }
  }
}

// Fase 38: função interna do servidor (assistente), NÃO endpoint público.
export async function getCatalog(): Promise<Catalog> {
  const db = publicDb();
  const storeId = await resolveSingleStoreId(db).catch(() => null);
  if (!storeId) return { products: [], categories: [], error: true };
  // Data local da loja (place_order usa America/Sao_Paulo): UTC faria o
  // fechamento de hoje sumir da config entre 21h e 24h BRT.
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
  }).format(new Date());
  const loadProducts = (select: string, scoped = true) => {
    let q = db
      .from("products")
      .select(select as typeof PRODUCT_SELECT_LEGACY)
      .eq("active", true)
      .eq("status", "active");
    if (scoped) q = q.or(storeScopeOr(storeId));
    return q.order("id").limit(5000);
  };
  const load = () =>
    Promise.all([
      db
        .from("categories")
        .select("slug, name, emoji")
        .or(storeScopeOr(storeId))
        .order("sort_order"),
      loadProducts(PRODUCT_SELECT_FASE17),
      db.from("delivery_settings").select("*").maybeSingle(),
      db
        .from("delivery_slots")
        .select("id, label, start_hour, end_hour, capacity, weekdays")
        .eq("active", true)
        .order("start_hour"),
      db.from("delivery_zones").select("name, cep_start, cep_end, fee_override").eq("active", true),
      db.from("delivery_closures").select("day, reason").gte("day", today).order("day").limit(200),
    ]);

  // Falhas passageiras do servidor de dados (reinício, cache de tabelas): tenta de novo antes de desistir.
  let [cats, prods, st, sl, zn, cl] = await load();
  for (let attempt = 1; attempt <= 2 && (cats.error || prods.error); attempt++) {
    console.error("getCatalog tentativa", attempt, redactForLog(cats.error ?? prods.error));
    await new Promise((r) => setTimeout(r, 400 * attempt));
    [cats, prods, st, sl, zn, cl] = await load();
  }
  // Migration 0008 ainda não aplicada neste ambiente: as colunas novas não
  // existem e o select falha. Cai para o select legado em vez de derrubar a
  // vitrine (sem peso/variação/branding até a migration ser aplicada).
  let fase17 = !prods.error;
  if (prods.error && !cats.error) {
    const legacy = await loadProducts(PRODUCT_SELECT_LEGACY, false);
    if (!legacy.error) {
      console.error(
        "getCatalog: usando select legado (migration 0008 pendente?)",
        redactForLog(prods.error),
      );
      prods = legacy;
      fase17 = false;
    }
  }
  if (cats.error || prods.error) {
    console.error("getCatalog", redactForLog(cats.error ?? prods.error));
    return { products: [], categories: [], error: true };
  }

  // Variações ativas + marca da loja padrão. Falha aqui não derruba o
  // catálogo: produto sem variação continua vendável como antes.
  const variantsByProduct = new Map<string, ProductVariant[]>();
  let store: StoreBranding | undefined;
  if (fase17) {
    const [vars, storeRow] = await Promise.all([
      db
        .from("product_variants")
        .select(
          "id, product_id, name, price, old_price, stock, min_stock, sku, ean, packaging, size_label, image_url, status, external_id",
        )
        .eq("status", "active")
        .or(storeScopeOr(storeId))
        .order("name")
        .limit(10000),
      (async () => {
        const full = await db
          .from("stores")
          .select(
            "id, slug, name, logo_url, primary_color, contact_whatsapp, contact_email, address, orders_paused, orders_paused_message, operation_state, pause_expected_return_at, pause_auto_reopen_at, pause_responsible_name" as never,
          )
          .eq("id", storeId)
          .eq("active", true)
          .maybeSingle();
        if (!full.error) return full;
        return db
          .from("stores")
          .select(
            "id, slug, name, logo_url, primary_color, contact_whatsapp, contact_email, address",
          )
          .eq("id", storeId)
          .eq("active", true)
          .maybeSingle();
      })(),
    ]);
    if (vars.error) console.error("getCatalog variações", redactForLog(vars.error));
    for (const v of vars.data ?? []) {
      const list = variantsByProduct.get(v.product_id) ?? [];
      list.push(mapVariant(v));
      variantsByProduct.set(v.product_id, list);
    }
    if (storeRow.error) console.error("getCatalog loja", redactForLog(storeRow.error));
    if (storeRow.data)
      store = mapStoreBranding(storeRow.data as Parameters<typeof mapStoreBranding>[0]);
  }

  const products: Product[] = (prods.data as CatalogProductRow[]).map((r) =>
    mapCatalogProduct(r, variantsByProduct.get(r.id) ?? []),
  );
  await applyCommercialAvailability(db, products);

  // Popularidade real (Fase 19): unidades vendidas nos últimos 30 dias via
  // `best_sellers` (só agregados, sem dados de clientes; retorna vazio com
  // menos de 3 pedidos válidos no período). Só os 24 mais vendidos ganham
  // `popularity`; os demais ficam sem o campo (sem dado, não zero inventado).
  // Falha aqui não derruba o catálogo: a vitrine abre sem o ranking.
  try {
    const { data: best, error: bestError } = await db.rpc("best_sellers", { _limit: 24 });
    if (bestError) console.error("getCatalog best_sellers", redactForLog(bestError));
    else if (best?.length) {
      const quantityById = new Map(best.map((r) => [r.product_id, Number(r.quantity)]));
      for (const p of products) {
        const quantity = quantityById.get(p.id);
        if (quantity != null) p.popularity = quantity;
      }
    }
  } catch (e) {
    console.error("getCatalog best_sellers", redactForLog(e));
  }
  // Ordena IDs numericamente para manter a ordem original da vitrine.
  products.sort((a, b) => Number(a.id) - Number(b.id) || a.id.localeCompare(b.id));

  const delivery: DeliveryConfig | undefined =
    st.data && sl.data && zn.data && cl.data
      ? {
          minOrder: Number(st.data["min_order"]),
          fee: Number(st.data["delivery_fee"]),
          freeThreshold:
            st.data["free_threshold"] == null ? null : Number(st.data["free_threshold"]),
          minLeadMinutes: st.data["min_lead_minutes"],
          maxDaysAhead: st.data["max_days_ahead"],
          slots: sl.data.map((r) => ({
            id: r.id,
            label: r.label,
            startHour: r.start_hour,
            endHour: r.end_hour,
            capacity: r.capacity,
            weekdays: r.weekdays,
          })),
          zones: zn.data.map((z) => ({
            name: z.name,
            cepStart: z.cep_start,
            cepEnd: z.cep_end,
            feeOverride: z.fee_override == null ? null : Number(z.fee_override),
          })),
          closures: cl.data,
          deliveryEnabled: (st.data as { delivery_enabled?: boolean }).delivery_enabled !== false,
          pickupEnabled: (st.data as { pickup_enabled?: boolean }).pickup_enabled !== false,
          pickupAddress: (st.data as { pickup_address?: string | null }).pickup_address ?? null,
          pickupInstructions:
            (st.data as { pickup_instructions?: string | null }).pickup_instructions ?? null,
        }
      : undefined;
  if (!delivery)
    console.error(
      "getCatalog: configuração de entrega indisponível",
      redactForLog(st.error ?? sl.error ?? zn.error ?? cl.error),
    );

  return {
    products,
    categories: cats.data,
    ...(delivery ? { delivery } : {}),
    ...(store ? { store } : {}),
  };
}

/** Vagas restantes por dia/faixa (só contagens). */
export const getSlotAvailability = createServerFn({ method: "GET" })
  .inputValidator((d: { from: string; to: string }) => {
    const re = /^\d{4}-\d{2}-\d{2}$/;
    if (!re.test(d.from) || !re.test(d.to)) throw new Error("Datas inválidas");
    return d;
  })
  .handler(async ({ data }) => {
    const { data: rows, error } = await publicDb().rpc("slot_availability", {
      _from: data.from,
      _to: data.to,
    });
    if (error) {
      console.error("slot_availability", redactForLog(error));
      return { remaining: null as Record<string, number> | null };
    }
    const remaining: Record<string, number> = {};
    for (const r of rows ?? []) remaining[`${r.day}|${r.slot_id}`] = r.remaining;
    return { remaining };
  });

// ---------------------------------------------------------------------------
// Fase 37 — catálogo leve no root + hidratação sob demanda.
// O root NÃO carrega mais até 5.000 produtos: só categorias, entrega, marca
// e destaques (ofertas reais + mais vendidos reais, teto fixo). Páginas de
// categoria/busca paginam no servidor (searchCatalogPage); carrinho,
// favoritos, listas, despensa e receitas hidratam por IDs
// (getProductsByIds) e a página do produto busca por slug.
// `getCatalog` (completo) fica só para uso server-side do assistente.
// ---------------------------------------------------------------------------

export const HIGHLIGHT_LIMIT = 48;
const BY_IDS_LIMIT = 200;

type Db = ReturnType<typeof publicDb>;

/** Variações ativas só dos produtos pedidos (antes: até 10.000 no root). */
async function variantsFor(db: Db, productIds: string[]) {
  const map = new Map<string, ProductVariant[]>();
  if (!productIds.length) return map;
  const storeId = await resolveSingleStoreId(db).catch(() => null);
  if (!storeId) return map;
  const { data, error } = await db
    .from("product_variants")
    .select(
      "id, product_id, name, price, old_price, stock, min_stock, sku, ean, packaging, size_label, image_url, status, external_id",
    )
    .eq("status", "active")
    .or(storeScopeOr(storeId))
    .in("product_id", productIds)
    .order("name")
    .limit(2000);
  if (error) console.error("variantsFor", redactForLog(error));
  for (const v of data ?? []) {
    const list = map.get(v.product_id) ?? [];
    list.push(mapVariant(v));
    map.set(v.product_id, list);
  }
  return map;
}

async function mapRowsWithVariants(db: Db, rows: CatalogProductRow[]): Promise<Product[]> {
  const variants = await variantsFor(
    db,
    rows.map((r) => r.id),
  );
  const products = rows.map((r) => mapCatalogProduct(r, variants.get(r.id) ?? []));
  await applyCommercialAvailability(db, products);
  return products;
}

/** Produtos ativos por IDs (teto 200), na ordem pedida; ausentes não voltam. */
export const getProductsByIds = createServerFn({ method: "GET" })
  .inputValidator((d: { ids: string[] }) => {
    const ids = [...new Set((d?.ids ?? []).filter((i) => typeof i === "string" && i.length <= 64))];
    return { ids: ids.slice(0, BY_IDS_LIMIT) };
  })
  .handler(async ({ data }): Promise<{ products: Product[] }> => {
    if (!data.ids.length) return { products: [] };
    const db = publicDb();
    const storeId = await resolveSingleStoreId(db).catch(() => null);
    if (!storeId) return { products: [] };
    const run = (select: string, scoped = true) => {
      let q = db
        .from("products")
        .select(select as typeof PRODUCT_SELECT_LEGACY)
        .eq("active", true)
        .eq("status", "active")
        .in("id", data.ids);
      if (scoped) q = q.or(storeScopeOr(storeId));
      return q.limit(BY_IDS_LIMIT);
    };
    let result = await run(PRODUCT_SELECT_FASE17);
    if (result.error) {
      const legacy = await run(PRODUCT_SELECT_LEGACY, false);
      if (!legacy.error) result = legacy;
    }
    if (result.error) {
      console.error("getProductsByIds", redactForLog(result.error));
      return { products: [] };
    }
    const products = await mapRowsWithVariants(db, result.data as CatalogProductRow[]);
    const order = new Map(data.ids.map((id, i) => [id, i]));
    products.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    return { products };
  });

/** Um produto ativo por slug (+ relacionados por IDs), p/ SSR da página. */
export const getProductBySlug = createServerFn({ method: "GET" })
  .inputValidator((d: { slug: string }) => {
    const slug = String(d?.slug ?? "")
      .trim()
      .toLowerCase();
    if (!/^[a-z0-9-]{1,120}$/.test(slug)) throw new Error("Produto inválido");
    return { slug };
  })
  .handler(async ({ data }): Promise<{ product: Product | null; related: Product[] }> => {
    const db = publicDb();
    const storeId = await resolveSingleStoreId(db).catch(() => null);
    if (!storeId) return { product: null, related: [] };
    const run = (select: string, scoped = true) => {
      let q = db
        .from("products")
        .select(select as typeof PRODUCT_SELECT_LEGACY)
        .eq("active", true)
        .eq("status", "active")
        .eq("slug", data.slug);
      if (scoped) q = q.or(storeScopeOr(storeId));
      return q.maybeSingle();
    };
    let result = await run(PRODUCT_SELECT_FASE17);
    if (result.error) {
      const legacy = await run(PRODUCT_SELECT_LEGACY, false);
      if (!legacy.error) result = legacy;
    }
    if (result.error) {
      console.error("getProductBySlug", redactForLog(result.error));
      return { product: null, related: [] };
    }
    if (!result.data) return { product: null, related: [] };
    const [product] = await mapRowsWithVariants(db, [result.data as CatalogProductRow]);
    const relatedIds = (product!.relatedIds ?? []).filter((id) => id !== product!.id).slice(0, 8);
    let related: Product[] = [];
    if (relatedIds.length) {
      const rel = await db
        .from("products")
        .select(PRODUCT_SELECT_FASE17 as typeof PRODUCT_SELECT_LEGACY)
        .eq("active", true)
        .eq("status", "active")
        .or(storeScopeOr(storeId))
        .in("id", relatedIds)
        .limit(8);
      if (!rel.error && rel.data)
        related = await mapRowsWithVariants(db, rel.data as CatalogProductRow[]);
    }
    return { product: product!, related };
  });

export type CatalogFacets = { brands: string[]; subcats: string[]; units: string[] };

/** Facetas de filtro (marcas/subcategorias/unidades) sem carregar produtos. */
export const getCatalogFacets = createServerFn({ method: "GET" }).handler(
  async (): Promise<CatalogFacets> => {
    const db = publicDb();
    try {
      const { data, error } = await db.rpc("catalog_facets" as never);
      if (!error && data) {
        const f = data as unknown as CatalogFacets;
        return { brands: f.brands ?? [], subcats: f.subcats ?? [], units: f.units ?? [] };
      }
    } catch {
      /* RPC 0029 ainda não aplicada: fallback abaixo */
    }
    // Fallback pré-0029: só 3 colunas leves, distinto no servidor de app.
    const { data, error } = await db
      .from("products")
      .select("brand, subcategory, unit")
      .eq("active", true)
      .eq("status", "active")
      .limit(5000);
    if (error) {
      console.error("getCatalogFacets", redactForLog(error));
      return { brands: [], subcats: [], units: [] };
    }
    const uniq = (vals: (string | null)[]) =>
      [...new Set(vals.filter((v): v is string => !!v?.trim()))].sort((a, b) =>
        a.localeCompare(b, "pt-BR"),
      );
    return {
      brands: uniq((data ?? []).map((r) => r.brand)),
      subcats: uniq((data ?? []).map((r) => r.subcategory)),
      units: uniq((data ?? []).map((r) => r.unit)),
    };
  },
);

/**
 * Root leve (Fase 37): categorias + destaques + entrega + marca.
 * Destaques = ofertas reais (old_price) e mais vendidos reais
 * (`best_sellers`), teto HIGHLIGHT_LIMIT. Erro de dados = `error: true`
 * com listas vazias, como antes (a loja mostra aviso, não quebra).
 */
export const getCatalogLight = createServerFn({ method: "GET" }).handler(
  async (): Promise<Catalog> => {
    const db = publicDb();
    const storeId = await resolveSingleStoreId(db).catch(() => null);
    if (!storeId) return { products: [], categories: [], error: true, light: true };
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(
      new Date(),
    );
    const offersQuery = (select: string, scoped = true) => {
      let q = db
        .from("products")
        .select(select as typeof PRODUCT_SELECT_LEGACY)
        .eq("active", true)
        .eq("status", "active")
        .not("old_price", "is", null);
      if (scoped) q = q.or(storeScopeOr(storeId));
      return q.order("old_price", { ascending: false }).limit(HIGHLIGHT_LIMIT);
    };
    const [cats, offers, st, sl, zn, cl, storeRow, counts] = await Promise.all([
      db
        .from("categories")
        .select("slug, name, emoji")
        .or(storeScopeOr(storeId))
        .order("sort_order"),
      offersQuery(PRODUCT_SELECT_FASE17),
      db.from("delivery_settings").select("*").maybeSingle(),
      db
        .from("delivery_slots")
        .select("id, label, start_hour, end_hour, capacity, weekdays")
        .eq("active", true)
        .order("start_hour"),
      db.from("delivery_zones").select("name, cep_start, cep_end, fee_override").eq("active", true),
      db.from("delivery_closures").select("day, reason").gte("day", today).order("day").limit(200),
      // Pausa (0036) quando a coluna existe; antes dela, select legado
      // p/ a marca não sumir da vitrine.
      (async (): Promise<{
        data: Parameters<typeof mapStoreBranding>[0] | null;
        error: unknown;
      }> => {
        const withPause = await db
          .from("stores")
          .select(
            "id, slug, name, logo_url, primary_color, contact_whatsapp, contact_email, address, orders_paused, orders_paused_message, operation_state, pause_expected_return_at, pause_auto_reopen_at, pause_responsible_name" as never,
          )
          .eq("id", storeId)
          .eq("active", true)
          .maybeSingle();
        if (!withPause.error)
          return withPause as {
            data: Parameters<typeof mapStoreBranding>[0] | null;
            error: unknown;
          };
        const pause0036 = await db
          .from("stores")
          .select(
            "id, slug, name, logo_url, primary_color, contact_whatsapp, contact_email, address, orders_paused, orders_paused_message" as never,
          )
          .eq("id", storeId)
          .eq("active", true)
          .maybeSingle();
        if (!pause0036.error)
          return pause0036 as {
            data: Parameters<typeof mapStoreBranding>[0] | null;
            error: unknown;
          };
        return db
          .from("stores")
          .select(
            "id, slug, name, logo_url, primary_color, contact_whatsapp, contact_email, address",
          )
          .eq("id", storeId)
          .eq("active", true)
          .maybeSingle();
      })(),
      // Contagem agregada em SQL com escopo da loja (0036): sem teto de
      // linhas. Fallback pré-0036 pagina até o fim (correto acima de
      // 10k, só mais lento) em vez de reduzir um limit(10000) truncado.
      (async (): Promise<{ data: Record<string, number> | null; error: unknown }> => {
        const rpc = await (
          db as unknown as {
            rpc: (
              fn: string,
              args: Record<string, unknown>,
            ) => Promise<{ data: unknown; error: unknown }>;
          }
        ).rpc("catalog_category_counts", { _store_id: storeId });
        if (!rpc.error && rpc.data && typeof rpc.data === "object") {
          return {
            data: Object.fromEntries(
              Object.entries(rpc.data as Record<string, unknown>).map(([k, v]) => [
                k,
                Number(v) || 0,
              ]),
            ),
            error: null,
          };
        }
        const counts: Record<string, number> = {};
        for (let offset = 0; ; offset += 1000) {
          const page = await db
            .from("products")
            .select("category_slug")
            .eq("active", true)
            .eq("status", "active")
            .or(storeScopeOr(storeId))
            .order("id")
            .range(offset, offset + 999);
          if (page.error) return { data: null, error: page.error };
          for (const x of page.data ?? [])
            counts[x.category_slug] = (counts[x.category_slug] ?? 0) + 1;
          if (!page.data || page.data.length < 1000) break;
        }
        return { data: counts, error: null };
      })().catch(() => ({ data: null, error: null })),
    ]);
    let offerRows = offers;
    if (offers.error && !cats.error) {
      const legacy = await offersQuery(PRODUCT_SELECT_LEGACY, false);
      if (!legacy.error) offerRows = legacy;
    }
    if (cats.error || offerRows.error) {
      console.error("getCatalogLight", redactForLog(cats.error ?? offerRows.error));
      return { products: [], categories: [], error: true, light: true };
    }
    let rows = (offerRows.data ?? []) as CatalogProductRow[];
    // Completa com mais vendidos reais que ainda não estão nas ofertas.
    try {
      const { data: best } = await db.rpc("best_sellers", { _limit: 24 });
      const have = new Set(rows.map((r) => r.id));
      const missing = (best ?? []).map((r) => r.product_id).filter((id) => !have.has(id));
      if (missing.length && rows.length < HIGHLIGHT_LIMIT) {
        const extra = await db
          .from("products")
          .select(PRODUCT_SELECT_FASE17 as typeof PRODUCT_SELECT_LEGACY)
          .eq("active", true)
          .eq("status", "active")
          .or(storeScopeOr(storeId))
          .in("id", missing.slice(0, HIGHLIGHT_LIMIT - rows.length));
        if (!extra.error && extra.data) {
          const qty = new Map((best ?? []).map((r) => [r.product_id, Number(r.quantity)]));
          rows = [...rows, ...(extra.data as CatalogProductRow[])];
          const products = await mapRowsWithVariants(db, rows);
          for (const p of products) if (qty.has(p.id)) p.popularity = qty.get(p.id);
          return finishLight(db, cats.data, products, st, sl, zn, cl, storeRow, counts);
        }
      }
    } catch (e) {
      console.error("getCatalogLight best_sellers", redactForLog(e));
    }
    const products = await mapRowsWithVariants(db, rows);
    return finishLight(db, cats.data, products, st, sl, zn, cl, storeRow, counts);
  },
);

function finishLight(
  _db: Db,
  categories: Category[],
  products: Product[],
  st: { data: Record<string, unknown> | null; error: unknown },
  sl: {
    data:
      | {
          id: string;
          label: string;
          start_hour: number;
          end_hour: number;
          capacity: number;
          weekdays: number[];
        }[]
      | null;
    error: unknown;
  },
  zn: {
    data:
      { name: string; cep_start: string; cep_end: string; fee_override: number | null }[] | null;
    error: unknown;
  },
  cl: { data: { day: string; reason: string | null }[] | null; error: unknown },
  storeRow: { data: Parameters<typeof mapStoreBranding>[0] | null; error: unknown },
  counts: { data: unknown; error: unknown },
): Catalog {
  const delivery: DeliveryConfig | undefined =
    st.data && sl.data && zn.data && cl.data
      ? {
          minOrder: Number(st.data["min_order"]),
          fee: Number(st.data["delivery_fee"]),
          freeThreshold:
            st.data["free_threshold"] == null ? null : Number(st.data["free_threshold"]),
          minLeadMinutes: st.data["min_lead_minutes"] as number,
          maxDaysAhead: st.data["max_days_ahead"] as number,
          slots: sl.data.map((r) => ({
            id: r.id,
            label: r.label,
            startHour: r.start_hour,
            endHour: r.end_hour,
            capacity: r.capacity,
            weekdays: r.weekdays,
          })),
          zones: zn.data.map((z) => ({
            name: z.name,
            cepStart: z.cep_start,
            cepEnd: z.cep_end,
            feeOverride: z.fee_override == null ? null : Number(z.fee_override),
          })),
          closures: cl.data as DeliveryConfig["closures"],
          deliveryEnabled: st.data["delivery_enabled"] !== false,
          pickupEnabled: st.data["pickup_enabled"] !== false,
          pickupAddress: (st.data["pickup_address"] as string | null) ?? null,
          pickupInstructions: (st.data["pickup_instructions"] as string | null) ?? null,
        }
      : undefined;
  const categoryCounts =
    counts.data && typeof counts.data === "object"
      ? (counts.data as Record<string, number>)
      : undefined;
  return {
    products,
    categories,
    light: true,
    ...(delivery ? { delivery } : {}),
    ...(storeRow.data ? { store: mapStoreBranding(storeRow.data) } : {}),
    ...(categoryCounts ? { categoryCounts } : {}),
  };
}

/**
 * Entradas do sitemap (só servidor, chamado por src/server.ts):
 * produtos ativos com slug + categorias, lastmod = updated_at real.
 * Páginas fixas/receitas entram no chamador. Teto 10.000 URLs por arquivo
 * (limite do protocolo é 50.000; acima disso, sitemap index — futuro).
 */
export async function loadSitemapCatalogServer(): Promise<{
  products: { slug: string; updatedAt?: string }[];
  categories: { slug: string }[];
  hasOffers: boolean;
}> {
  const db = publicDb();
  const storeId = await resolveSingleStoreId(db).catch(() => null);
  if (!storeId) return { products: [], categories: [], hasOffers: false };
  const [prods, cats, offers] = await Promise.all([
    db
      .from("products")
      .select("slug, updated_at")
      .eq("active", true)
      .eq("status", "active")
      .or(storeScopeOr(storeId))
      .not("slug", "is", null)
      .order("updated_at", { ascending: false })
      .limit(10000),
    db.from("categories").select("slug").or(storeScopeOr(storeId)).order("sort_order"),
    db
      .from("products")
      .select("id", { count: "exact", head: true })
      .eq("active", true)
      .eq("status", "active")
      .or(storeScopeOr(storeId))
      .not("old_price", "is", null),
  ]);
  if (prods.error) console.error("sitemap produtos", redactForLog(prods.error));
  if (cats.error) console.error("sitemap categorias", redactForLog(cats.error));
  return {
    products: (prods.data ?? [])
      .filter((r): r is { slug: string; updated_at: string } => !!r.slug)
      .map((r) => ({ slug: r.slug, updatedAt: r.updated_at })),
    categories: cats.data ?? [],
    hasOffers: (offers.count ?? 0) > 0,
  };
}
