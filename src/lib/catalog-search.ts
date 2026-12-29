/** Busca, filtros e ordenação do catálogo — regras puras (testadas em catalog-search.test.ts). */
import { isAvailable, type Category, type DietKey, type Product } from "@/data/products";

export const normalize = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();

const tokens = (s: string) =>
  normalize(s)
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/**
 * Pontua o produto para a busca: todas as palavras digitadas precisam aparecer
 * (início de palavra vale mais) em nome, marca ou departamento. 0 = não corresponde.
 */
export function scoreProduct(p: Product, q: string, catName = "") {
  const qs = tokens(q);
  if (qs.length === 0) return 1;
  const name = tokens(p.name);
  const brand = tokens(p.brand);
  const cat = tokens(`${catName} ${p.category}`);
  let score = 0;
  for (const t of qs) {
    const hit = (ws: string[], w: number) =>
      ws.some((x) => x === t)
        ? w * 3
        : ws.some((x) => x.startsWith(t))
          ? w * 2
          : ws.some((x) => x.includes(t))
            ? w
            : 0;
    const s = Math.max(hit(name, 3), hit(brand, 2), hit(cat, 1));
    if (s === 0) return 0;
    score += s;
  }
  if (normalize(p.name).startsWith(normalize(q))) score += 5;
  return score;
}

export function searchProducts(products: Product[], q: string, categories: Category[] = []) {
  if (!normalize(q)) return products;
  const names = new Map(categories.map((c) => [c.slug, c.name]));
  return products
    .map((p) => ({ p, s: scoreProduct(p, q, names.get(p.category)) }))
    .filter((r) => r.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((r) => r.p);
}

/** Sugestões de termos (departamentos e marcas) para o texto digitado. */
export function suggestTerms(products: Product[], categories: Category[], q: string, max = 4) {
  const n = normalize(q);
  if (n.length < 2) return [];
  const out: { kind: "category" | "brand"; label: string; value: string }[] = [];
  for (const c of categories)
    if (normalize(c.name).includes(n)) out.push({ kind: "category", label: c.name, value: c.slug });
  const brands = [...new Set(products.map((p) => p.brand))].sort();
  for (const b of brands)
    if (normalize(b).includes(n)) out.push({ kind: "brand", label: b, value: b });
  return out.slice(0, max);
}

export const SORTS = [
  { id: "relevance", label: "Relevância" },
  { id: "price-asc", label: "Menor preço" },
  { id: "price-desc", label: "Maior preço" },
  { id: "name", label: "Nome (A–Z)" },
  { id: "discount", label: "Maior desconto" },
] as const;
export type SortId = (typeof SORTS)[number]["id"];

export type CatalogFilters = {
  q: string;
  cats: string[];
  brands: string[];
  min?: number | undefined;
  max?: number | undefined;
  offers: boolean;
  available: boolean;
  diets: DietKey[];
  sort: SortId;
};

export const discountPct = (p: Product) =>
  p.oldPrice && p.oldPrice > p.price ? 1 - p.price / p.oldPrice : 0;

export function hasActiveFilters(f: CatalogFilters) {
  return !!(
    normalize(f.q) ||
    f.cats.length ||
    f.brands.length ||
    f.min != null ||
    f.max != null ||
    f.offers ||
    f.available ||
    f.diets.length
  );
}

export function applyFilters(products: Product[], f: CatalogFilters, categories: Category[] = []) {
  const brandSet = new Set(f.brands);
  const catSet = new Set(f.cats);
  const list = searchProducts(products, f.q, categories).filter(
    (p) =>
      (catSet.size === 0 || catSet.has(p.category)) &&
      (brandSet.size === 0 || brandSet.has(p.brand)) &&
      (f.min == null || p.price >= f.min) &&
      (f.max == null || p.price <= f.max) &&
      (!f.offers || discountPct(p) > 0) &&
      (!f.available || isAvailable(p)) &&
      f.diets.every((d) => p[d] === true),
  );
  const by = (fn: (a: Product, b: Product) => number) => [...list].sort(fn);
  switch (f.sort) {
    case "price-asc":
      return by((a, b) => a.price - b.price);
    case "price-desc":
      return by((a, b) => b.price - a.price);
    case "name":
      return by((a, b) => a.name.localeCompare(b.name, "pt-BR"));
    case "discount":
      return by((a, b) => discountPct(b) - discountPct(a));
    default:
      return list; // relevância (ordem da busca) ou vitrine
  }
}
