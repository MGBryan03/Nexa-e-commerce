/**
 * Mapeamento puro linha-do-banco → produto da vitrine (Fase 17).
 * Separado de `catalog.functions.ts` para ser testável sem servidor/rede.
 * Campos novos são opcionais na linha: catálogo pré-migration (fallback
 * legado) mapeia igual, só sem peso/variação/loja.
 */
import type { Product, ProductVariant, StoreBranding } from "@/data/products";
import type { Tables } from "@/integrations/supabase/types";

export type CatalogProductRow = CommercialAvailability &
  Partial<Tables<"products">> &
  Pick<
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
  >;

/** Disponibilidade comercial do servidor (0037), quando presente. */
export type CommercialAvailability = {
  available_qty?: number | string | null;
  stock_state?: string | null;
  availability_updated_at?: string | null;
};

export type CatalogVariantRow = CommercialAvailability &
  Pick<
    Tables<"product_variants">,
    | "id"
    | "product_id"
    | "name"
    | "price"
    | "old_price"
    | "stock"
    | "min_stock"
    | "sku"
    | "ean"
    | "packaging"
    | "size_label"
    | "image_url"
    | "status"
    | "external_id"
  >;

const num = (v: number | null | undefined) => (v == null ? undefined : Number(v));

/**
 * Aplica a disponibilidade comercial (0037) sobre o cache físico:
 * stock exibível vira floor(disponível), desconhecido vira null.
 * Sem os campos (pré-0037) mantém o comportamento legado.
 */
export function commercialStock(r: CommercialAvailability & { stock?: number | null }): {
  stock: number | null;
  availableQty?: number | null;
  stockState?: "available" | "out_of_stock" | "unknown";
  availabilityUpdatedAt?: string;
} {
  if (r.stock_state == null && r.available_qty === undefined) return { stock: r.stock ?? null };
  const availableQty =
    r.stock_state === "unknown" || r.available_qty == null ? null : Number(r.available_qty);
  return {
    stock: availableQty == null ? null : Math.floor(availableQty),
    availableQty,
    stockState: (r.stock_state ??
      (availableQty == null ? "unknown" : availableQty > 0 ? "available" : "out_of_stock")) as
      "available" | "out_of_stock" | "unknown",
    ...(r.availability_updated_at ? { availabilityUpdatedAt: r.availability_updated_at } : {}),
  };
}

/** Peso da embalagem em gramas / volume em ml, a partir de valor+unidade. */
export function weightGramsOf(value: number | null | undefined, unit: string | null | undefined) {
  if (value == null) return undefined;
  const factor = unit === "kg" ? 1000 : unit === "mg" ? 0.001 : 1;
  return Number(value) * factor;
}
export function volumeMlOf(value: number | null | undefined, unit: string | null | undefined) {
  if (value == null) return undefined;
  return Number(value) * (unit === "l" ? 1000 : 1);
}

export function mapVariant(r: CatalogVariantRow): ProductVariant {
  return {
    id: r.id,
    name: r.name,
    price: Number(r.price),
    ...(r.old_price != null ? { oldPrice: Number(r.old_price) } : {}),
    ...commercialStock(r),
    ...(r.min_stock != null ? { minStock: r.min_stock } : {}),
    ...(r.sku ? { sku: r.sku } : {}),
    ...(r.ean ? { ean: r.ean } : {}),
    ...(r.packaging ? { packaging: r.packaging } : {}),
    ...(r.size_label ? { sizeLabel: r.size_label } : {}),
    ...(r.image_url ? { imageUrl: r.image_url } : {}),
    status: (r.status as ProductVariant["status"]) ?? "active",
    active: r.status === "active",
    ...(r.external_id ? { externalId: r.external_id } : {}),
  };
}

export function mapCatalogProduct(r: CatalogProductRow, variants: ProductVariant[] = []): Product {
  const weightGrams = weightGramsOf(r.weight_value, r.weight_unit);
  const volumeMl = volumeMlOf(r.volume_value, r.volume_unit);
  const pricePerKg = num(r.price_per_kg);
  const weightTolerancePercent = num(r.weight_tolerance_percent);
  const weightValue = num(r.weight_value);
  const volumeValue = num(r.volume_value);
  const weightUnit = (r.weight_unit ?? undefined) as Product["weightUnit"];
  const volumeUnit = (r.volume_unit ?? undefined) as Product["volumeUnit"];
  const details = Object.fromEntries(
    Object.entries({
      manufacturer: r.manufacturer,
      subcategory: r.subcategory,
      short_description: r.short_description,
      description: r.description,
      net_content: r.net_content,
      ingredients: r.ingredients,
      nutrition: r.nutrition,
      allergens: r.allergens,
      origin: r.origin,
      storage_info: r.storage_info,
      notes: r.notes,
    }).filter(([, v]) => !!v),
  ) as NonNullable<Product["details"]>;
  return {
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
    images: r.images ?? [],
    relatedIds: r.related_ids ?? [],
    ...(r.pack_qty != null ? { packQty: r.pack_qty } : {}),
    details,
    ...(r.subcategory ? { subcategory: r.subcategory } : {}),
    ...(r.gluten_free ? { glutenFree: true } : {}),
    ...(r.lactose_free ? { lactoseFree: true } : {}),
    ...(r.vegan ? { vegan: true } : {}),
    ...(r.organic ? { organic: true } : {}),
    ...(r.high_protein ? { highProtein: true } : {}),
    ...commercialStock(r),
    ...(r.updated_at ? { updatedAt: r.updated_at } : {}),
    // Fase 17 — nomes canônicos do backend + equivalentes que a UI consome.
    ...(r.store_id ? { storeId: r.store_id } : {}),
    ...(r.category_name ? { categoryName: r.category_name } : {}),
    ...(r.sku ? { sku: r.sku } : {}),
    ...(r.ean ? { ean: r.ean } : {}),
    ...(r.external_id ? { externalId: r.external_id } : {}),
    saleMode: r.sale_mode === "weight" ? "weight" : "unit",
    ...(pricePerKg != null ? { pricePerKg } : {}),
    ...(r.min_increment_grams != null
      ? { minIncrementGrams: r.min_increment_grams, weightStepGrams: r.min_increment_grams }
      : {}),
    ...(r.default_grams != null ? { defaultGrams: r.default_grams } : {}),
    ...(weightTolerancePercent != null ? { weightTolerancePercent } : {}),
    ...(weightValue != null ? { weightValue } : {}),
    ...(weightUnit ? { weightUnit } : {}),
    ...(weightGrams != null ? { weightGrams } : {}),
    ...(volumeValue != null ? { volumeValue } : {}),
    ...(volumeUnit ? { volumeUnit } : {}),
    ...(volumeMl != null ? { volumeMl } : {}),
    ...(variants.length ? { variants } : {}),
  };
}

export function mapStoreBranding(
  r: Pick<
    Tables<"stores">,
    | "id"
    | "slug"
    | "name"
    | "logo_url"
    | "primary_color"
    | "contact_whatsapp"
    | "contact_email"
    | "address"
  > & {
    // 0036/0037 (tipos gerados ainda sem as colunas).
    orders_paused?: boolean | null;
    orders_paused_message?: string | null;
    operation_state?: string | null;
    pause_expected_return_at?: string | null;
    pause_auto_reopen_at?: string | null;
    pause_responsible_name?: string | null;
  },
): StoreBranding {
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    ...(r.logo_url ? { logoUrl: r.logo_url } : {}),
    ...(r.primary_color ? { primaryColor: r.primary_color } : {}),
    ...(r.contact_whatsapp ? { contactWhatsapp: r.contact_whatsapp } : {}),
    ...(r.contact_email ? { contactEmail: r.contact_email } : {}),
    ...(r.address ? { address: r.address } : {}),
    ...storeOperationOf(r),
  };
}

/**
 * Estado efetivo da loja (0037): reabertura automática vencida já
 * conta como aberta, igual ao guard do banco. Sem as colunas novas
 * (pré-0037) deriva do booleano da 0036.
 */
export function storeOperationOf(
  r: {
    orders_paused?: boolean | null;
    orders_paused_message?: string | null;
    operation_state?: string | null;
    pause_expected_return_at?: string | null;
    pause_auto_reopen_at?: string | null;
    pause_responsible_name?: string | null;
  },
  now = Date.now(),
): Partial<StoreBranding> {
  const stored = r.operation_state ?? (r.orders_paused ? "temporarily_closed" : "open");
  const reopened =
    stored !== "open" &&
    r.pause_auto_reopen_at != null &&
    Date.parse(r.pause_auto_reopen_at) <= now;
  const operationState = (reopened ? "open" : stored) as NonNullable<
    StoreBranding["operationState"]
  >;
  const paused = operationState === "temporarily_closed" || operationState === "maintenance";
  return {
    // Sem coluna nova e sem pausa (pré-0037): omite, aberto é o padrão.
    ...(r.operation_state != null || operationState !== "open" ? { operationState } : {}),
    ...(paused ? { ordersPaused: true } : {}),
    ...(!reopened && r.orders_paused_message
      ? { ordersPausedMessage: r.orders_paused_message }
      : {}),
    ...(!reopened && r.pause_expected_return_at
      ? { pauseExpectedReturnAt: r.pause_expected_return_at }
      : {}),
    ...(!reopened && r.pause_auto_reopen_at ? { pauseAutoReopenAt: r.pause_auto_reopen_at } : {}),
    ...(!reopened && r.pause_responsible_name
      ? { pauseResponsibleName: r.pause_responsible_name }
      : {}),
  };
}
