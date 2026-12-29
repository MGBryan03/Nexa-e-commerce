import { createServerFn } from "@tanstack/react-start";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import type { Category, Product } from "@/data/products";
import type { DeliveryConfig } from "@/lib/delivery";

/** `error` = o servidor de dados não respondeu; a loja mostra um aviso em vez de quebrar. */
export type Catalog = {
  products: Product[];
  categories: Category[];
  delivery?: DeliveryConfig;
  error?: true;
};

/** Catálogo público (somente produtos ativos — garantido pela política de acesso do banco). */
function publicDb() {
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
  const today = new Date().toISOString().slice(0, 10);
  const load = () =>
    Promise.all([
      db.from("categories").select("slug, name, emoji").order("sort_order"),
      db
        .from("products")
        .select(
          "id, name, brand, category_slug, price, old_price, unit, emoji, image_url, gluten_free, lactose_free, vegan, organic, high_protein, stock, slug, images, manufacturer, subcategory, short_description, description, net_content, pack_qty, ingredients, nutrition, allergens, origin, storage_info, notes, related_ids",
        )
        .eq("active", true)
        .eq("status", "active")
        .order("id")
        .limit(5000),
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
  if (cats.error || prods.error) {
    console.error("getCatalog", cats.error ?? prods.error);
    return { products: [], categories: [], error: true };
  }

  const products: Product[] = prods.data.map((r) => ({
    id: r.id,
    name: r.name,
    brand: r.brand,
    category: r.category_slug,
    price: Number(r.price),
    ...(r.old_price != null ? { oldPrice: Number(r.old_price) } : {}),
    unit: r.unit,
    emoji: r.emoji,
    ...(r.image_url ? { imageUrl: r.image_url } : {}),
    ...(r.slug ? { slug: r.slug } : {}),
    images: r.images,
    relatedIds: r.related_ids,
    ...(r.pack_qty != null ? { packQty: r.pack_qty } : {}),
    details: Object.fromEntries(Object.entries({manufacturer: r.manufacturer, subcategory: r.subcategory, short_description: r.short_description, description: r.description, net_content: r.net_content, ingredients: r.ingredients, nutrition: r.nutrition, allergens: r.allergens, origin: r.origin, storage_info: r.storage_info, notes: r.notes}).filter(([,v]) => !!v)) as NonNullable<Product["details"]>,
    ...(r.gluten_free ? { glutenFree: true } : {}),
    ...(r.lactose_free ? { lactoseFree: true } : {}),
    ...(r.vegan ? { vegan: true } : {}),
    ...(r.organic ? { organic: true } : {}),
    ...(r.high_protein ? { highProtein: true } : {}),
    stock: r.stock,
  }));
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
        }
      : undefined;
  if (!delivery)
    console.error(
      "getCatalog: configuração de entrega indisponível",
      st.error ?? sl.error ?? zn.error ?? cl.error,
    );

  return { products, categories: cats.data, ...(delivery ? { delivery } : {}) };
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
