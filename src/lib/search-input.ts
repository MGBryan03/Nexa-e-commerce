/**
 * Validação pura da entrada da busca paginada (Fase 19).
 * Separado de `search.functions.ts` para ser testável sem servidor/rede
 * (importar a server function num teste arrastaria o runtime do TanStack).
 *
 * Política: limitar/coagir em vez de rejeitar — página fora do intervalo é
 * presa ao limite, texto é truncado, filtro desconhecido é descartado.
 * Só entrada que nem objeto é (string/número/array) é erro.
 */

/** Ordenações aceitas; as mesmas da UI (`catalog-search`) + popularidade real. */
export const SEARCH_SORTS = [
  "relevance",
  "price-asc",
  "price-desc",
  "name",
  "popularity",
  "discount",
  "savings",
  "unit-price",
] as const;
export type SearchSort = (typeof SEARCH_SORTS)[number];

/** Dieta (nome da UI ou da coluna) → coluna booleana de `products`. */
export const DIET_COLUMNS = {
  glutenFree: "gluten_free",
  lactoseFree: "lactose_free",
  vegan: "vegan",
  organic: "organic",
  highProtein: "high_protein",
} as const;
export type DietFilter = keyof typeof DIET_COLUMNS;

const DIET_ALIASES: Record<string, DietFilter> = {
  glutenfree: "glutenFree",
  gluten_free: "glutenFree",
  lactosefree: "lactoseFree",
  lactose_free: "lactoseFree",
  vegan: "vegan",
  organic: "organic",
  highprotein: "highProtein",
  high_protein: "highProtein",
};

export type SearchPageInput = {
  q: string;
  cats: string[];
  brands: string[];
  subcats: string[];
  units: string[];
  min?: number | undefined;
  max?: number | undefined;
  offers: boolean;
  available: boolean;
  diets: string[];
  sort: string;
  page: number;
  pageSize: number;
};

export const SEARCH_Q_MAX = 120;
export const SEARCH_PAGE_SIZE_MAX = 60;
export const SEARCH_PAGE_SIZE_DEFAULT = 24;
const SEARCH_PAGE_MAX = 10_000;
const SEARCH_LIST_MAX = 50;
const SEARCH_ITEM_MAX = 80;

const clampInt = (value: unknown, fallback: number, min: number, max: number) => {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
};

/** Lista de filtros: só strings não vazias, sem duplicar, com teto de itens/tamanho. */
const stringList = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim().slice(0, SEARCH_ITEM_MAX);
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    if (out.length >= SEARCH_LIST_MAX) break;
  }
  return out;
};

const priceBound = (value: unknown): number | undefined => {
  if (value == null || value === "") return undefined;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};

const normalizeSort = (value: unknown): SearchSort => {
  if (value === "price") return "price-asc";
  return (SEARCH_SORTS as readonly string[]).includes(value as string)
    ? (value as SearchSort)
    : "relevance";
};

/** Dietas válidas, no nome canônico da UI, sem duplicar (desconhecidas caem fora). */
const normalizeDiets = (value: unknown): DietFilter[] => {
  const out: DietFilter[] = [];
  for (const item of stringList(value)) {
    const diet = DIET_ALIASES[item.toLowerCase()];
    if (diet && !out.includes(diet)) out.push(diet);
  }
  return out;
};

/**
 * Normaliza a entrada da busca paginada: `page >= 1`,
 * `pageSize` entre 1 e 60, `q` com no máximo 120 caracteres.
 * `min > max` é invertido (intervalo vazio viraria "nenhum produto" sem aviso).
 */
export function validateSearchPageInput(raw: unknown): SearchPageInput {
  if (raw == null) raw = {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("Busca inválida.");
  const d = raw as Record<string, unknown>;
  let min = priceBound(d["min"]);
  let max = priceBound(d["max"]);
  if (min != null && max != null && min > max) [min, max] = [max, min];
  return {
    q: typeof d["q"] === "string" ? d["q"].trim().slice(0, SEARCH_Q_MAX) : "",
    cats: stringList(d["cats"]),
    brands: stringList(d["brands"]),
    subcats: stringList(d["subcats"]),
    units: stringList(d["units"]),
    ...(min != null ? { min } : {}),
    ...(max != null ? { max } : {}),
    offers: d["offers"] === true,
    available: d["available"] === true,
    diets: normalizeDiets(d["diets"]),
    sort: normalizeSort(d["sort"]),
    page: clampInt(d["page"], 1, 1, SEARCH_PAGE_MAX),
    pageSize: clampInt(d["pageSize"], SEARCH_PAGE_SIZE_DEFAULT, 1, SEARCH_PAGE_SIZE_MAX),
  };
}

/**
 * Termo registrável em `search_terms` (sem PII): 2–80 caracteres depois de
 * aparar/colapsar espaços; e-mail e sequência longa de dígitos (telefone/CPF)
 * são recusados. Retorna `null` quando não deve registrar — quem chama
 * responde `recorded: false` sem erro. A normalização final (minúsculas, sem
 * acento) é da RPC `record_search_term`, igual à da busca.
 */
export function normalizeSearchTerm(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const term = raw.trim().replace(/\s+/g, " ");
  if (term.length < 2 || term.length > 80) return null;
  if (term.includes("@") || /\d{8,}/.test(term)) return null;
  return term;
}
