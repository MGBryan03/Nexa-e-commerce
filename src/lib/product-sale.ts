/**
 * Venda por peso e variações — regras puras da UI (sem React, sem rede).
 *
 * Os campos novos do catálogo/admin ainda estão chegando pelo backend, então
 * a leitura aceita o nome canônico em camelCase (o que a UI espera do
 * catálogo) e os equivalentes em snake_case (colunas do banco), sempre com
 * campos opcionais: produto sem nenhum deles continua sendo venda por
 * unidade, como antes.
 *
 * Nomes canônicos esperados do backend:
 * - catálogo (camelCase): saleMode, pricePerKg, weightStepGrams,
 *   minWeightGrams, maxWeightGrams, weightTolerancePercent, weightGrams,
 *   volumeMl, subcategory, variants[{id,name,price,pricePerKg,stock,sku,active}]
 * - admin/banco (snake_case, migration Fase 17): sale_mode, price_per_kg,
 *   min_increment_grams (incremento), default_grams (peso padrão/mínimo),
 *   weight_tolerance_percent, weight_value/weight_unit, volume_value/
 *   volume_unit, category_name; variações em product_variants
 *   {id,name,price,old_price,stock,sku,ean,packaging,size_label,status}
 *
 * Semântica da quantidade por peso: `qty` no carrinho é o número de
 * INCREMENTOS (ex.: incremento de 100 g, qty 5 = ≈500 g estimadas).
 * O valor é estimado: o final sai do peso efetivamente separado.
 */
import type { Product } from "@/data/products";

export type { ProductVariant, SaleMode } from "@/data/products";
import type { ProductVariant, SaleMode } from "@/data/products";

export type WeightConfig = {
  stepGrams: number;
  minGrams: number;
  maxGrams: number | null;
  pricePerKg: number;
  /** Tolerância aceita sem confirmação (%). 0 = qualquer diferença é confirmada. */
  tolerancePercent: number;
};

type Raw = Record<string, unknown>;
const raw = (p: unknown): Raw => (typeof p === "object" && p !== null ? (p as Raw) : {});

const num = (...values: unknown[]): number | undefined => {
  for (const v of values) {
    if (v == null || v === "") continue;
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
};
const str = (...values: unknown[]): string | undefined => {
  for (const v of values) if (typeof v === "string" && v.trim()) return v.trim();
  return undefined;
};

export function getSaleMode(p: Product): SaleMode {
  const r = raw(p);
  const mode = str(r["saleMode"], r["sale_mode"], r["saleType"], r["sale_type"]);
  if (mode === "weight" || mode === "by_weight" || mode === "fracionado") return "weight";
  if (r["soldByWeight"] === true || r["sold_by_weight"] === true || r["byWeight"] === true)
    return "weight";
  return "unit";
}

export const isWeightProduct = (p: Product) => getSaleMode(p) === "weight";

function toVariant(v: unknown): ProductVariant | null {
  const r = raw(v);
  const id = str(r["id"], r["variantId"], r["variant_id"], r["sku"]);
  const name = str(r["name"], r["label"], r["title"], r["option"]);
  if (!id || !name) return null;
  const stock = num(r["stock"], r["inventory"]);
  const label = [name, str(r["packaging"]), str(r["sizeLabel"], r["size_label"])]
    .filter(Boolean)
    .join(" · ");
  return {
    id,
    name: label,
    ...(num(r["price"]) != null ? { price: num(r["price"]) } : {}),
    ...(num(r["oldPrice"], r["old_price"]) != null
      ? { oldPrice: num(r["oldPrice"], r["old_price"]) }
      : {}),
    ...(str(r["packaging"]) ? { packaging: str(r["packaging"]) } : {}),
    ...(str(r["sizeLabel"], r["size_label"])
      ? { sizeLabel: str(r["sizeLabel"], r["size_label"]) }
      : {}),
    ...(str(r["imageUrl"], r["image_url"]) ? { imageUrl: str(r["imageUrl"], r["image_url"]) } : {}),
    ...(str(r["ean"]) ? { ean: str(r["ean"]) } : {}),
    ...(r["status"] === "active" || r["status"] === "inactive" || r["status"] === "archived"
      ? { status: r["status"] as ProductVariant["status"] }
      : {}),
    ...(num(r["pricePerKg"], r["price_per_kg"]) != null
      ? { pricePerKg: num(r["pricePerKg"], r["price_per_kg"]) }
      : {}),
    ...(stock != null ? { stock } : r["stock"] === null ? { stock: null } : {}),
    ...(str(r["sku"]) ? { sku: str(r["sku"]) } : {}),
    ...(typeof r["active"] === "boolean"
      ? { active: r["active"] }
      : typeof r["available"] === "boolean"
        ? { active: r["available"] }
        : typeof r["status"] === "string"
          ? { active: r["status"] === "active" }
          : {}),
    ...(num(r["weightGrams"], r["weight_grams"]) != null
      ? { weightGrams: num(r["weightGrams"], r["weight_grams"]) }
      : {}),
    ...(num(r["volumeMl"], r["volume_ml"]) != null
      ? { volumeMl: num(r["volumeMl"], r["volume_ml"]) }
      : {}),
  };
}

/** Variações do produto (vazio = produto simples, como antes). */
export function getVariants(p: Product): ProductVariant[] {
  const r = raw(p);
  const list = r["variants"] ?? r["product_variants"] ?? r["options"];
  if (!Array.isArray(list)) return [];
  return list.map(toVariant).filter((v): v is ProductVariant => v !== null);
}

export const isVariantAvailable = (v: ProductVariant) =>
  v.active !== false &&
  (v.stockState
    ? v.stockState !== "out_of_stock"
    : v.availableQty !== undefined
      ? v.availableQty == null || v.availableQty > 0
      : v.stock !== 0);

export function findVariant(p: Product, variantId?: string | null): ProductVariant | undefined {
  if (!variantId) return undefined;
  return getVariants(p).find((v) => v.id === variantId);
}

/** Primeira variação disponível (adição rápida: complementos, busca, despensa). */
export function defaultVariant(p: Product): ProductVariant | undefined {
  const variants = getVariants(p);
  return variants.find(isVariantAvailable) ?? variants[0];
}

export function getWeightConfig(p: Product, variant?: ProductVariant): WeightConfig {
  const r = raw(p);
  const stepGrams =
    num(
      r["weightStepGrams"],
      r["weight_step_grams"],
      r["stepGrams"],
      r["step_grams"],
      r["weightIncrementGrams"],
      r["weight_increment_grams"],
      r["incrementGrams"],
      r["increment_grams"],
      r["minIncrementGrams"],
      r["min_increment_grams"],
    ) ?? 100;
  const step = stepGrams > 0 ? stepGrams : 100;
  const minGrams =
    num(
      r["minWeightGrams"],
      r["min_weight_grams"],
      r["minGrams"],
      r["min_grams"],
      r["defaultGrams"],
      r["default_grams"],
    ) ?? step;
  const maxGrams =
    num(r["maxWeightGrams"], r["max_weight_grams"], r["maxGrams"], r["max_grams"]) ?? null;
  const pricePerKg =
    variant?.pricePerKg ?? num(r["pricePerKg"], r["price_per_kg"]) ?? variant?.price ?? p.price;
  const tolerancePercent =
    num(
      r["weightTolerancePercent"],
      r["weight_tolerance_percent"],
      r["tolerancePercent"],
      r["tolerance_percent"],
      r["weightTolerancePct"],
      r["weight_tolerance_pct"],
    ) ?? 0;
  return {
    stepGrams: step,
    minGrams: Math.max(step, minGrams),
    maxGrams: maxGrams != null && maxGrams >= step ? maxGrams : null,
    pricePerKg,
    tolerancePercent: Math.max(0, tolerancePercent),
  };
}

/** Incrementos mínimos/máximos selecionáveis (qty do carrinho). */
export const minWeightQty = (cfg: WeightConfig) =>
  Math.max(1, Math.ceil(cfg.minGrams / cfg.stepGrams));
export const maxWeightQty = (cfg: WeightConfig) =>
  cfg.maxGrams == null
    ? null
    : Math.max(minWeightQty(cfg), Math.floor(cfg.maxGrams / cfg.stepGrams));

export const estimatedGrams = (qty: number, cfg: WeightConfig) => qty * cfg.stepGrams;

/** Valor estimado de `qty` incrementos, arredondado em centavos. */
export const weightLineTotal = (qty: number, cfg: WeightConfig) =>
  Math.round((estimatedGrams(qty, cfg) / 1000) * cfg.pricePerKg * 100) / 100;

/** "500 g", "1 kg", "1,5 kg". */
export function formatGrams(grams: number): string {
  if (grams < 1000) return `${Math.round(grams)} g`;
  const kg = grams / 1000;
  return `${kg.toLocaleString("pt-BR", { maximumFractionDigits: 3 })} kg`;
}

/** Aviso de peso estimado/valor final, com a tolerância configurada. */
export function weightNotice(cfg: WeightConfig): string {
  const base =
    "Peso e valor estimados: o valor final é calculado pelo peso efetivamente separado na loja.";
  return cfg.tolerancePercent > 0
    ? `${base} Diferenças de até ${cfg.tolerancePercent.toLocaleString("pt-BR")}% são aceitas; acima disso, confirmamos com você antes de cobrar.`
    : `${base} Sem tolerância: qualquer diferença de peso é confirmada com você antes de cobrar.`;
}

export const getSubcategory = (p: Product): string | undefined =>
  str(raw(p)["subcategory"], p.details?.subcategory);

export function getWeightGrams(p: Product): number | undefined {
  const r = raw(p);
  const direct = num(r["weightGrams"], r["weight_grams"]);
  if (direct != null) return direct;
  const value = num(r["weightValue"], r["weight_value"]);
  if (value == null) return undefined;
  const unit = str(r["weightUnit"], r["weight_unit"]) ?? "g";
  return unit === "kg" ? value * 1000 : unit === "mg" ? value / 1000 : value;
}
export function getVolumeMl(p: Product): number | undefined {
  const r = raw(p);
  const direct = num(r["volumeMl"], r["volume_ml"]);
  if (direct != null) return direct;
  const value = num(r["volumeValue"], r["volume_value"]);
  if (value == null) return undefined;
  const unit = str(r["volumeUnit"], r["volume_unit"]) ?? "ml";
  return unit === "l" ? value * 1000 : value;
}

/* ------------------------------------------------------------------ */
/* Variações em texto estruturado simples (admin)                      */
/* Uma por linha: id | nome | preço | estoque | sku                    */
/* - id vazio é gerado do nome; preço/estoque/sku podem ficar vazios.  */
/* - aceita ";" no lugar de "|" e vírgula decimal no preço.            */
/* ------------------------------------------------------------------ */

const slugify = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "variacao";

export function parseVariantsText(text: string): { variants: ProductVariant[]; errors: string[] } {
  const variants: ProductVariant[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .forEach((line, i) => {
      const parts = line.split(/[|;]/).map((s) => s.trim());
      // Linha só com nome (sem separadores) também vale.
      const [idRaw, nameRaw, priceRaw, stockRaw, skuRaw] =
        parts.length === 1 ? ["", parts[0], "", "", ""] : parts;
      const name = nameRaw || idRaw || "";
      if (!name) {
        errors.push(`Linha ${i + 1}: informe o nome da variação.`);
        return;
      }
      const id = slugify(idRaw || name);
      if (seen.has(id)) {
        errors.push(`Linha ${i + 1}: variação repetida ("${id}").`);
        return;
      }
      seen.add(id);
      const price = priceRaw ? Number(priceRaw.replace(/\./g, "").replace(",", ".")) : undefined;
      if (priceRaw && (!Number.isFinite(price) || (price ?? 0) <= 0)) {
        errors.push(`Linha ${i + 1}: preço inválido ("${priceRaw}").`);
        return;
      }
      const stock = stockRaw ? Number(stockRaw) : undefined;
      if (stockRaw && (!Number.isInteger(stock) || (stock ?? -1) < 0)) {
        errors.push(`Linha ${i + 1}: estoque inválido ("${stockRaw}").`);
        return;
      }
      variants.push({
        id,
        name,
        ...(price != null ? { price } : {}),
        ...(stock != null ? { stock } : {}),
        ...(skuRaw ? { sku: skuRaw } : {}),
      });
    });
  return { variants, errors };
}

export function formatVariantsText(variants: ProductVariant[]): string {
  return variants
    .map((v) =>
      [v.id, v.name, v.price ?? v.pricePerKg ?? "", v.stock ?? "", v.sku ?? ""]
        .join(" | ")
        .replace(/(\s*\|\s*)+$/, ""),
    )
    .join("\n");
}
