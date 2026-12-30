/** Busca, filtros e ordenação do catálogo — regras puras (testadas em catalog-search.test.ts). */
import {
  dietFilters,
  isAvailable,
  type Category,
  type DietKey,
  type Product,
} from "@/data/products";
import { compareBySavings, compareByUnitPrice, hideOutOfStock } from "@/lib/fase24-25-ui-core";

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

/** Produto visível na busca/vitrine: inativo ou arquivado nunca aparece. */
export const isSearchable = (p: Product) => p.status !== "inactive" && p.status !== "archived";

/**
 * Sinônimos comerciais genéricos (termo buscado -> termos equivalentes).
 * Só termos genéricos/de categoria — nada de marca além do apelido consagrado
 * "coca". Configurável: passe um mapa próprio (mesclado sobre este) ou
 * `{ synonyms }` para `searchProducts`/`scoreProduct`/`applyFilters`/`suggestTerms`.
 */
export type SearchSynonyms = Readonly<Record<string, readonly string[]>>;
export type SearchOptions = { synonyms?: SearchSynonyms };

export const SEARCH_SYNONYMS: SearchSynonyms = {
  coca: ["coca cola", "coca-cola"],
  refri: ["refrigerante"],
  refrigerante: ["refri"],
  breja: ["cerveja"],
  cerva: ["cerveja"],
  bolacha: ["biscoito"],
  biscoito: ["bolacha"],
  miojo: ["macarrao instantaneo"],
  aipim: ["mandioca", "macaxeira"],
  macaxeira: ["mandioca", "aipim"],
  mandioca: ["aipim", "macaxeira"],
  jerimum: ["abobora"],
  abobora: ["jerimum"],
  detergente: ["lava loucas"],
  "lava loucas": ["detergente"],
  "sabao em po": ["lava roupas"],
  "lava roupas": ["sabao em po"],
  achocolatado: ["chocolate em po"],
  "chocolate em po": ["achocolatado"],
  azeite: ["oleo de oliva"],
  "oleo de oliva": ["azeite"],
  energetico: ["energy drink"],
  "cafe soluvel": ["cafe instantaneo"],
  "cafe instantaneo": ["cafe soluvel"],
  frango: ["galinha"],
  galinha: ["frango"],
  "carne moida": ["carne bovina moida"],
  "papel higienico": ["papel sanitario"],
  "papel sanitario": ["papel higienico"],
  "creme dental": ["pasta de dente"],
  "pasta de dente": ["creme dental"],
};

/** Mapa normalizado: chave = frase normalizada, valor = frases em tokens. */
type SynonymMap = Map<string, string[][]>;

function resolveSynonyms(arg?: SearchSynonyms | SearchOptions): SynonymMap {
  const custom: SearchSynonyms | undefined =
    arg && "synonyms" in arg ? (arg as SearchOptions).synonyms : (arg as SearchSynonyms);
  const merged: Record<string, readonly string[]> = { ...SEARCH_SYNONYMS, ...custom };
  const map: SynonymMap = new Map();
  for (const [key, values] of Object.entries(merged)) {
    const k = tokens(key).join(" ");
    if (!k) continue;
    const phrases = values.map(tokens).filter((t) => t.length > 0);
    if (phrases.length) map.set(k, phrases);
  }
  return map;
}

/**
 * Distância de edição (Damerau–Levenshtein simplificado: transposição de
 * letras vizinhas custa 1, ex.: "arrzo" -> "arroz").
 */
export function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev2: number[] | null = null;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i, ...Array<number>(n).fill(0)];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        cur[j] = Math.min(cur[j]!, prev2![j - 2]! + 1);
    }
    prev2 = prev;
    prev = cur;
  }
  return prev[n]!;
}

/**
 * Tolerância a erro de digitação por tamanho do termo buscado:
 * até 3 letras nenhum (evita falso positivo curto, ex.: "uva" x "ovo"),
 * 4–6 letras 1 edição ("arros" -> "arroz"), 7+ letras até 2 edições.
 */
export const typoThreshold = (term: string) => (term.length <= 3 ? 0 : term.length <= 6 ? 1 : 2);

function isTypoOf(term: string, word: string): number {
  const max = typoThreshold(term);
  if (max === 0 || /^\d+$/.test(term) || Math.abs(term.length - word.length) > max) return 0;
  // Termo curto com a 1ª letra diferente costuma ser outra palavra ("coca" x "foca").
  if (term.length < 6 && term[0] !== word[0]) return 0;
  const d = editDistance(term, word);
  return d > 0 && d <= max ? d : 0;
}

/** Termos buscáveis gerados pelas características alimentares verificadas. */
const DIET_TERMS: Record<DietKey, string> = {
  glutenFree: "sem gluten zero gluten gluten free",
  lactoseFree: "sem lactose zero lactose lactose free",
  vegan: "vegano vegana vegan",
  organic: "organico organica organic",
  highProtein: "proteico proteina high protein fitness",
};

type Field = { words: string[]; weight: number };

function productFields(p: Product, catName: string): Field[] {
  const detailValues = p.details ? Object.values(p.details).filter(Boolean).join(" ") : "";
  const diet = (Object.keys(DIET_TERMS) as DietKey[])
    .filter((d) => p[d] === true)
    .map((d) => DIET_TERMS[d])
    .join(" ");
  return [
    { words: tokens(p.name), weight: 10 },
    { words: tokens(p.brand), weight: 7 },
    { words: tokens(`${p.subcategory ?? ""} ${p.details?.subcategory ?? ""}`), weight: 5 },
    { words: tokens(diet), weight: 5 },
    { words: tokens(`${catName} ${p.categoryName ?? ""} ${p.category}`), weight: 4 },
    { words: tokens(detailValues), weight: 2 },
    { words: tokens(p.unit), weight: 1 },
  ];
}

/** SKU/EAN do produto e das variantes, só alfanumérico ("ABC-123" -> "abc123"). */
const productCodes = (p: Product) =>
  [p.sku, p.ean, ...(p.variants ?? []).flatMap((v) => [v.sku, v.ean])]
    .filter((c): c is string => !!c)
    .map((c) => normalize(c).replace(/[^a-z0-9]/g, ""))
    .filter(Boolean);

/** Fator de casamento termo x palavra: exato > prefixo > contido > erro de digitação. */
function wordFactor(term: string, word: string): number {
  if (word === term) return 3;
  if (word.startsWith(term)) return 2;
  if (term.length >= 3 && word.includes(term)) return 1;
  const d = isTypoOf(term, word);
  return d === 1 ? 0.9 : d === 2 ? 0.6 : 0;
}

const termScore = (fields: Field[], term: string) =>
  Math.max(
    0,
    ...fields.map((f) => f.weight * Math.max(0, ...f.words.map((w) => wordFactor(term, w)))),
  );

/** Frase sinônima casa se todas as palavras dela casam (média, com leve desconto). */
function phraseScore(fields: Field[], phrase: string[]): number {
  let total = 0;
  for (const t of phrase) {
    const s = termScore(fields, t);
    if (s === 0) return 0;
    total += s;
  }
  return (total / phrase.length) * 0.85;
}

const DIET_PHRASES: { phrase: string[]; key: DietKey; namePattern: RegExp }[] = [
  { phrase: ["sem", "lactose"], key: "lactoseFree", namePattern: /\b(sem|zero) lactose\b/ },
  { phrase: ["zero", "lactose"], key: "lactoseFree", namePattern: /\b(sem|zero) lactose\b/ },
  { phrase: ["lactose", "free"], key: "lactoseFree", namePattern: /\b(sem|zero) lactose\b/ },
  { phrase: ["sem", "gluten"], key: "glutenFree", namePattern: /\b(sem|zero) gluten\b/ },
  { phrase: ["zero", "gluten"], key: "glutenFree", namePattern: /\b(sem|zero) gluten\b/ },
  { phrase: ["gluten", "free"], key: "glutenFree", namePattern: /\b(sem|zero) gluten\b/ },
];

/**
 * Separa "sem/zero lactose|glúten" da busca: vira boost de relevância (produto
 * com a característica ou o nome correspondente sobe), sem excluir o produto
 * comum que casa o restante ("leite sem lactose" ainda lista o leite comum,
 * abaixo do zero lactose). Só a frase, sem restante, filtra pela característica.
 */
function parseDietPhrases(qs: string[]) {
  const rest = [...qs];
  const boosts: (typeof DIET_PHRASES)[number][] = [];
  for (const d of DIET_PHRASES) {
    for (let i = 0; i + d.phrase.length <= rest.length; i++) {
      if (d.phrase.every((t, j) => rest[i + j] === t)) {
        rest.splice(i, d.phrase.length);
        if (!boosts.some((b) => b.key === d.key)) boosts.push(d);
        break;
      }
    }
  }
  return { rest, boosts };
}

function scoreWith(p: Product, q: string, catName: string, synonyms: SynonymMap): number {
  if (!isSearchable(p)) return 0;
  const qs = tokens(q);
  if (qs.length === 0) return 1;
  const fields = productFields(p, catName);

  // SKU/EAN exato vai para o topo; fragmento de código também encontra.
  const queryCode = normalize(q).replace(/[^a-z0-9]/g, "");
  let codeScore = 0;
  if (queryCode.length >= 3) {
    for (const code of productCodes(p)) {
      if (code === queryCode) codeScore = Math.max(codeScore, 1000);
      else if (queryCode.length >= 4 && code.startsWith(queryCode))
        codeScore = Math.max(codeScore, 300);
      else if (queryCode.length >= 4 && code.includes(queryCode))
        codeScore = Math.max(codeScore, 150);
    }
  }

  const { rest, boosts } = parseDietPhrases(qs);
  const namePhrase = tokens(p.name).join(" ");
  const dietBoost = boosts.reduce(
    (sum, b) => sum + (p[b.key] === true || b.namePattern.test(namePhrase) ? 60 : 0),
    0,
  );

  if (rest.length === 0) {
    // Busca só pela característica ("sem lactose"): exige a característica.
    return dietBoost > 0 ? dietBoost + codeScore : codeScore;
  }

  let score = 0;
  for (const t of rest) {
    let s = termScore(fields, t);
    for (const phrase of synonyms.get(t) ?? []) s = Math.max(s, phraseScore(fields, phrase));
    if (s === 0) {
      // Sinônimo da frase inteira pode salvar ("lava loucas" -> detergente).
      const whole = (synonyms.get(rest.join(" ")) ?? []).reduce(
        (best, phrase) => Math.max(best, phraseScore(fields, phrase)),
        0,
      );
      return whole > 0 ? whole + dietBoost + codeScore : codeScore;
    }
    score += s;
  }

  // Relevância de frase: nome idêntico > começa com a frase > contém a frase.
  const phrase = rest.join(" ");
  if (namePhrase === phrase) score += 120;
  else if (namePhrase.startsWith(phrase)) score += 60;
  else if (namePhrase.includes(phrase)) score += 40;
  const brandPhrase = tokens(p.brand).join(" ");
  if (brandPhrase === phrase) score += 50;
  else if (brandPhrase.startsWith(phrase)) score += 25;

  return score + dietBoost + codeScore;
}

/**
 * Pontua o produto para a busca: todas as palavras digitadas precisam aparecer
 * (exato, parcial, sinônimo ou com erro de digitação tolerado) em nome, marca,
 * SKU/EAN, categoria, subcategoria, detalhes ou características. 0 = não corresponde.
 */
export function scoreProduct(
  p: Product,
  q: string,
  catName = "",
  synonyms?: SearchSynonyms | SearchOptions,
) {
  return scoreWith(p, q, catName, resolveSynonyms(synonyms));
}

type Scored = { p: Product; s: number; i: number };

function searchScored(
  products: Product[],
  q: string,
  categories: Category[],
  synonyms?: SearchSynonyms | SearchOptions,
): Scored[] {
  const active = products.filter(isSearchable);
  if (!normalize(q)) return active.map((p, i) => ({ p, s: 1, i }));
  const names = new Map(categories.map((c) => [c.slug, c.name]));
  const syn = resolveSynonyms(synonyms);
  return active
    .map((p, i) => ({ p, s: scoreWith(p, q, names.get(p.category) ?? "", syn), i }))
    .filter((r) => r.s > 0)
    .sort((a, b) => b.s - a.s || a.i - b.i);
}

export function searchProducts(
  products: Product[],
  q: string,
  categories: Category[] = [],
  synonyms?: SearchSynonyms | SearchOptions,
) {
  return searchScored(products, q, categories, synonyms).map((r) => r.p);
}

/** Vocabulário real do catálogo: palavra normalizada -> forma exibida + frequência. */
function vocabulary(products: Product[], categories: Category[]) {
  const vocab = new Map<string, { display: string; count: number }>();
  const add = (text: string) => {
    for (const raw of text.split(/[^A-Za-zÀ-ÖØ-öø-ÿ0-9]+/).filter(Boolean)) {
      const key = normalize(raw);
      if (key.length < 4 || /^\d+$/.test(key)) continue;
      const cur = vocab.get(key);
      if (cur) cur.count++;
      else vocab.set(key, { display: raw, count: 1 });
    }
  };
  for (const p of products.filter(isSearchable)) {
    add(p.name);
    add(p.brand);
    add(p.subcategory ?? p.details?.subcategory ?? "");
    add(p.categoryName ?? "");
  }
  for (const c of categories) add(c.name);
  return vocab;
}

/**
 * "Você quis dizer…": correções a partir do vocabulário real do catálogo
 * (nomes, marcas, categorias, subcategorias). Termo já existente ou curto
 * demais não gera sugestão.
 */
export function didYouMean(
  products: Product[],
  categories: Category[],
  q: string,
  max = 4,
): string[] {
  const qs = tokens(q);
  if (qs.length === 0 || max <= 0) return [];
  const vocab = vocabulary(products, categories);

  const candidatesFor = (term: string): string[] => {
    if (vocab.has(term) || typoThreshold(term) === 0) return [];
    return [...vocab.entries()]
      .map(([word, v]) => ({ word, ...v, d: isTypoOf(term, word) }))
      .filter((c) => c.d > 0)
      .sort(
        (a, b) =>
          a.d - b.d ||
          b.count - a.count ||
          Math.abs(a.word.length - term.length) - Math.abs(b.word.length - term.length) ||
          a.word.localeCompare(b.word),
      )
      .map((c) => c.display);
  };

  const perToken = qs.map(candidatesFor);
  const firstFixable = perToken.findIndex((c) => c.length > 0);
  if (firstFixable === -1) return [];

  const out: string[] = [];
  for (const candidate of perToken[firstFixable]!) {
    const phrase = qs
      .map((t, i) => (i === firstFixable ? candidate : (perToken[i]?.[0] ?? t)))
      .join(" ");
    if (normalize(phrase) !== normalize(q) && !out.includes(phrase)) out.push(phrase);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Sugestões de termos (departamentos e marcas) para o texto digitado,
 * incluindo casamento por sinônimo ("refri" -> Refrigerantes) e por erro
 * de digitação ("padaira" -> Padaria).
 */
export function suggestTerms(
  products: Product[],
  categories: Category[],
  q: string,
  max = 4,
  synonyms?: SearchSynonyms | SearchOptions,
) {
  const n = normalize(q);
  if (n.length < 2) return [];
  const syn = resolveSynonyms(synonyms);
  const qs = tokens(q);

  // 0 = contém o digitado, 1 = sinônimo, 2 = erro de digitação; -1 = não casa.
  const rank = (label: string): number => {
    const words = tokens(label);
    if (normalize(label).includes(n) || words.some((w) => w.startsWith(n))) return 0;
    for (const t of qs)
      for (const phrase of syn.get(t) ?? [])
        if (phrase.every((pt) => words.some((w) => w === pt || w.startsWith(pt)))) return 1;
    for (const t of qs) if (words.some((w) => isTypoOf(t, w) > 0)) return 2;
    return -1;
  };

  const found: {
    kind: "category" | "brand";
    label: string;
    value: string;
    r: number;
    i: number;
  }[] = [];
  categories.forEach((c, i) => {
    const r = rank(c.name);
    if (r >= 0) found.push({ kind: "category", label: c.name, value: c.slug, r, i });
  });
  const brands = [...new Set(products.filter(isSearchable).map((p) => p.brand))].sort((a, b) =>
    a.localeCompare(b, "pt-BR"),
  );
  brands.forEach((b, i) => {
    const r = rank(b);
    if (r >= 0) found.push({ kind: "brand", label: b, value: b, r, i: categories.length + i });
  });
  return found
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .slice(0, max)
    .map(({ kind, label, value }) => ({ kind, label, value }));
}

export const SORTS = [
  { id: "relevance", label: "Relevância" },
  { id: "popularity", label: "Mais vendidos" },
  { id: "price-asc", label: "Menor preço" },
  { id: "price-desc", label: "Maior preço" },
  { id: "name", label: "Nome (A–Z)" },
  { id: "discount", label: "Maior desconto" },
  { id: "savings", label: "Maior economia (R$)" },
  { id: "unit-price", label: "Menor preço por kg/L" },
] as const;
export type SortId = (typeof SORTS)[number]["id"];

/** Tamanhos de página da busca (Etapa 06): 12 padrão, 24 opcional. */
export const CATALOG_PAGE_SIZES = [12, 24] as const;
export type CatalogPageSize = (typeof CATALOG_PAGE_SIZES)[number];
export const DEFAULT_CATALOG_PAGE_SIZE: CatalogPageSize = 12;

export type CatalogFilters = {
  q: string;
  cats: string[];
  brands: string[];
  subcats: string[];
  units: string[];
  min?: number | undefined;
  max?: number | undefined;
  offers: boolean;
  available: boolean;
  /** Fase 25: ocultar esgotados (desconhecido continua visível). */
  hideOutOfStock?: boolean | undefined;
  favoritesOnly?: boolean | undefined;
  recentOnly?: boolean | undefined;
  view?: "grid" | "list" | undefined;
  diets: DietKey[];
  sort: SortId;
  /** Página ativa da busca (1-based); volta a 1 ao trocar filtro/ordenação. */
  page: number;
  pageSize: CatalogPageSize;
};

export const discountPct = (p: Product) =>
  p.oldPrice && p.oldPrice > p.price ? 1 - p.price / p.oldPrice : 0;

export function hasActiveFilters(f: CatalogFilters) {
  return !!(
    normalize(f.q) ||
    f.cats?.length ||
    f.brands?.length ||
    f.subcats?.length ||
    f.units?.length ||
    f.min != null ||
    f.max != null ||
    f.offers ||
    f.available ||
    f.hideOutOfStock ||
    f.favoritesOnly ||
    f.recentOnly ||
    f.diets?.length
  );
}

const popularityOf = (p: Product) =>
  typeof p.popularity === "number" && Number.isFinite(p.popularity) && p.popularity > 0
    ? p.popularity
    : 0;

export function applyFilters(
  products: Product[],
  f: CatalogFilters,
  categories: Category[] = [],
  synonyms?: SearchSynonyms | SearchOptions,
) {
  const brandSet = new Set(f.brands ?? []);
  const catSet = new Set(f.cats ?? []);
  const subcatSet = new Set((f.subcats ?? []).map(normalize));
  const unitSet = new Set((f.units ?? []).map(normalize));
  const diets = f.diets ?? [];
  const list = searchScored(products, f.q, categories, synonyms).filter(
    ({ p }) =>
      (catSet.size === 0 || catSet.has(p.category)) &&
      (brandSet.size === 0 || brandSet.has(p.brand)) &&
      (subcatSet.size === 0 ||
        subcatSet.has(normalize(p.subcategory ?? p.details?.subcategory ?? ""))) &&
      (unitSet.size === 0 || unitSet.has(normalize(p.unit))) &&
      (f.min == null || p.price >= f.min) &&
      (f.max == null || p.price <= f.max) &&
      (!f.offers || discountPct(p) > 0) &&
      (!f.available || isAvailable(p)) &&
      (!f.hideOutOfStock || hideOutOfStock(p)) &&
      diets.every((d) => p[d] === true),
  );
  const byName = (a: Scored, b: Scored) => a.p.name.localeCompare(b.p.name, "pt-BR") || a.i - b.i;
  const sorted = [...list];
  switch (f.sort) {
    case "popularity":
      // Sem dado de vendas (popularity ausente/0) empata em 0 e cai para
      // relevância, depois nome — sem inventar ranking.
      sorted.sort((a, b) => popularityOf(b.p) - popularityOf(a.p) || b.s - a.s || byName(a, b));
      break;
    case "price-asc":
      sorted.sort((a, b) => a.p.price - b.p.price || byName(a, b));
      break;
    case "price-desc":
      sorted.sort((a, b) => b.p.price - a.p.price || byName(a, b));
      break;
    case "name":
      sorted.sort(byName);
      break;
    case "discount":
      sorted.sort((a, b) => discountPct(b.p) - discountPct(a.p) || byName(a, b));
      break;
    case "savings":
      sorted.sort((a, b) => compareBySavings(a.p, b.p) || byName(a, b));
      break;
    case "unit-price":
      sorted.sort((a, b) => compareByUnitPrice(a.p, b.p) || byName(a, b));
      break;
    default:
      break; // relevância (ordem da busca) ou vitrine
  }
  return sorted.map((r) => r.p);
}

/* ------------------------------------------------------------------ */
/* Codec de URL: CatalogFilters <-> parâmetros de busca compartilháveis */
/* ------------------------------------------------------------------ */

const DIET_KEYS = new Set<string>(dietFilters.map((d) => d.key));
const SORT_IDS = new Set<string>(SORTS.map((s) => s.id));

/**
 * Filtros -> parâmetros de URL (q, cat, brand, sub, unit, min, max,
 * offers=1, available=1, diet, sort, pagina, tamanho). Vazios e os padrões
 * (relevance, página 1, tamanho 12) são omitidos.
 */
export function filtersToSearch(f: CatalogFilters): Record<string, string> {
  const out: Record<string, string> = {};
  const q = f.q?.trim();
  if (q) out["q"] = q;
  if (f.cats?.length) out["cat"] = f.cats.join(",");
  if (f.brands?.length) out["brand"] = f.brands.join(",");
  if (f.subcats?.length) out["sub"] = f.subcats.join(",");
  if (f.units?.length) out["unit"] = f.units.join(",");
  if (f.min != null && Number.isFinite(f.min) && f.min >= 0) out["min"] = String(f.min);
  if (f.max != null && Number.isFinite(f.max) && f.max >= 0) out["max"] = String(f.max);
  if (f.offers) out["offers"] = "1";
  if (f.available) out["available"] = "1";
  if (f.hideOutOfStock) out["sem-esgotados"] = "1";
  if (f.favoritesOnly) out["favoritos"] = "1";
  if (f.recentOnly) out["recentes"] = "1";
  if (f.view === "list") out["visao"] = "lista";
  if (f.diets?.length) out["diet"] = f.diets.join(",");
  if (f.sort && f.sort !== "relevance") out["sort"] = f.sort;
  if (Number.isFinite(f.page) && f.page > 1) out["pagina"] = String(Math.floor(f.page));
  if (f.pageSize === 24) out["tamanho"] = "24";
  return out;
}

const parseList = (v: unknown): string[] => {
  const raw = Array.isArray(v) ? v : v == null ? [] : [v];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" && typeof item !== "number") continue;
    for (const part of String(item).split(",")) {
      const s = part.trim();
      if (s && !out.includes(s)) out.push(s);
    }
  }
  return out;
};

const parsePrice = (v: unknown): number | undefined => {
  const n =
    typeof v === "number"
      ? v
      : typeof v === "string" && v.trim() !== ""
        ? Number(v.trim().replace(",", "."))
        : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};

const parseFlag = (v: unknown) => v === true || v === 1 || v === "1" || v === "true";

const parsePage = (v: unknown): number => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 1 ? Math.min(10_000, Math.floor(n)) : 1;
};

const parsePageSize = (v: unknown): CatalogPageSize =>
  Number(v) === 24 ? 24 : DEFAULT_CATALOG_PAGE_SIZE;

/**
 * Parâmetros de URL -> filtros, validando tudo: sort/diet desconhecidos são
 * descartados, números inválidos viram ausência, listas aceitam array ou
 * string separada por vírgula. min > max é corrigido trocando os valores.
 */
export function parseCatalogSearch(search: Record<string, unknown>): CatalogFilters {
  const s = search ?? {};
  let min = parsePrice(s["min"]);
  let max = parsePrice(s["max"]);
  if (min != null && max != null && min > max) [min, max] = [max, min];
  return {
    q: typeof s["q"] === "string" ? s["q"] : typeof s["q"] === "number" ? String(s["q"]) : "",
    cats: parseList(s["cat"]),
    brands: parseList(s["brand"]),
    subcats: parseList(s["sub"]),
    units: parseList(s["unit"]),
    min,
    max,
    offers: parseFlag(s["offers"]),
    available: parseFlag(s["available"]),
    hideOutOfStock: parseFlag(s["sem-esgotados"] ?? s["hideOutOfStock"]),
    favoritesOnly: parseFlag(s["favoritos"] ?? s["favoritesOnly"]),
    recentOnly: parseFlag(s["recentes"] ?? s["recentOnly"]),
    view: s["visao"] === "lista" || s["view"] === "list" ? "list" : "grid",
    diets: parseList(s["diet"]).filter((d): d is DietKey => DIET_KEYS.has(d)),
    sort:
      typeof s["sort"] === "string" && SORT_IDS.has(s["sort"])
        ? (s["sort"] as SortId)
        : "relevance",
    page: parsePage(s["pagina"] ?? s["page"]),
    pageSize: parsePageSize(s["tamanho"] ?? s["pageSize"]),
  };
}
