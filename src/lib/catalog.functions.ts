import { createServerFn } from "@tanstack/react-start";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import type { Category, Product, ProductVariant, StoreBranding } from "@/data/products";
import type { DeliveryConfig } from "@/lib/delivery";
import {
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
};

/** Loja padrão desta vitrine enquanto não há resolução por domínio/slug. */
export const DEFAULT_STORE_SLUG = "nexxa-ecommerce";

export const PRODUCT_SELECT_LEGACY =
  "id, name, brand, category_slug, price, old_price, unit, emoji, image_url, gluten_free, lactose_free, vegan, organic, high_protein, stock, slug, images, manufacturer, subcategory, short_description, description, net_content, pack_qty, ingredients, nutrition, allergens, origin, storage_info, notes, related_ids";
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

export const getCatalog = createServerFn({ method: "GET" }).handler(async (): Promise<Catalog> => {
  const db = publicDb();
  // Data local da loja (place_order usa America/Sao_Paulo): UTC faria o
  // fechamento de hoje sumir da config entre 21h e 24h BRT.
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
  }).format(new Date());
  const loadProducts = (select: string) =>
    db
      .from("products")
      .select(select as typeof PRODUCT_SELECT_LEGACY)
      .eq("active", true)
      .eq("status", "active")
      .order("id")
      .limit(5000);
  const load = () =>
    Promise.all([
      db.from("categories").select("slug, name, emoji").order("sort_order"),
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
    console.error("getCatalog tentativa", attempt, cats.error ?? prods.error);
    await new Promise((r) => setTimeout(r, 400 * attempt));
    [cats, prods, st, sl, zn, cl] = await load();
  }
  // Migration 0008 ainda não aplicada neste ambiente: as colunas novas não
  // existem e o select falha. Cai para o select legado em vez de derrubar a
  // vitrine (sem peso/variação/branding até a migration ser aplicada).
  let fase17 = !prods.error;
  if (prods.error && !cats.error) {
    const legacy = await loadProducts(PRODUCT_SELECT_LEGACY);
    if (!legacy.error) {
      console.error("getCatalog: usando select legado (migration 0008 pendente?)", prods.error);
      prods = legacy;
      fase17 = false;
    }
  }
  if (cats.error || prods.error) {
    console.error("getCatalog", cats.error ?? prods.error);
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
        .order("name")
        .limit(10000),
      db
        .from("stores")
        .select("id, slug, name, logo_url, primary_color, contact_whatsapp, contact_email, address")
        .eq("slug", DEFAULT_STORE_SLUG)
        .eq("active", true)
        .maybeSingle(),
    ]);
    if (vars.error) console.error("getCatalog variações", vars.error);
    for (const v of vars.data ?? []) {
      const list = variantsByProduct.get(v.product_id) ?? [];
      list.push(mapVariant(v));
      variantsByProduct.set(v.product_id, list);
    }
    if (storeRow.error) console.error("getCatalog loja", storeRow.error);
    if (storeRow.data) store = mapStoreBranding(storeRow.data);
  }

  const products: Product[] = (prods.data as CatalogProductRow[]).map((r) =>
    mapCatalogProduct(r, variantsByProduct.get(r.id) ?? []),
  );

  // Popularidade real (Fase 19): unidades vendidas nos últimos 30 dias via
  // `best_sellers` (só agregados, sem dados de clientes; retorna vazio com
  // menos de 3 pedidos válidos no período). Só os 24 mais vendidos ganham
  // `popularity`; os demais ficam sem o campo (sem dado, não zero inventado).
  // Falha aqui não derruba o catálogo: a vitrine abre sem o ranking.
  try {
    const { data: best, error: bestError } = await db.rpc("best_sellers", { _limit: 24 });
    if (bestError) console.error("getCatalog best_sellers", bestError);
    else if (best?.length) {
      const quantityById = new Map(best.map((r) => [r.product_id, Number(r.quantity)]));
      for (const p of products) {
        const quantity = quantityById.get(p.id);
        if (quantity != null) p.popularity = quantity;
      }
    }
  } catch (e) {
    console.error("getCatalog best_sellers", e);
  }
  // Ordena IDs numericamente para manter a ordem original da vitrine.
  products.sort((a, b) => Number(a.id) - Number(b.id) || a.id.localeCompare(b.id));

  const delivery: DeliveryConfig | undefined =
    st.data && sl.data && zn.data && cl.data
      ? {
          minOrder: Number(st.data.min_order),
          fee: Number(st.data.delivery_fee),
          freeThreshold: st.data.free_threshold == null ? null : Number(st.data.free_threshold),
          minLeadMinutes: st.data.min_lead_minutes,
          maxDaysAhead: st.data.max_days_ahead,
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
      st.error ?? sl.error ?? zn.error ?? cl.error,
    );

  return {
    products,
    categories: cats.data,
    ...(delivery ? { delivery } : {}),
    ...(store ? { store } : {}),
  };
});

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
      console.error("slot_availability", error);
      return { remaining: null as Record<string, number> | null };
    }
    const remaining: Record<string, number> = {};
    for (const r of rows ?? []) remaining[`${r.day}|${r.slot_id}`] = r.remaining;
    return { remaining };
  });
