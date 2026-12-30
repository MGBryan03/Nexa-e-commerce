/**
 * Busca inteligente paginada (Fase 19) — lado servidor.
 *
 * Caminho principal: RPC `search_products` (migration 0010) com normalização
 * sem acento, sinônimos, trigram (erro de digitação), FTS português, filtros
 * e popularidade real (vendas de 30 dias), paginando no banco.
 *
 * Enquanto a migration 0010 não é aplicada no ambiente, a RPC não existe e
 * cai para o fallback: consulta PostgREST paginada (`range` + `count exact`)
 * sobre produtos ativos, com os mesmos filtros. O fallback NÃO carrega o
 * catálogo todo; as diferenças são só de qualidade da busca:
 * - texto: `ilike` por palavra em nome/marca/SKU/EAN/departamento/subcategoria
 *   (sem sinônimo, sem correção de digitação, sensível a acento);
 * - ordenação: preço e nome de verdade; desconto aproxima por `old_price`
 *   desc; relevância e popularidade não têm como ser calculadas aqui e usam
 *   ordem estável por `id` (documentado, não é ranking disfarçado);
 * - `popularity` ausente nos produtos (sem dado, não zero inventado).
 */
import { redactForLog } from "@/lib/security-core";
import { createServerFn } from "@tanstack/react-start";
import { getRequestHeader } from "@tanstack/react-start/server";
import type { Product } from "@/data/products";
import { mapCatalogProduct, type CatalogProductRow } from "@/lib/catalog-map";
import { PRODUCT_SELECT_FASE17, PRODUCT_SELECT_LEGACY, publicDb } from "@/lib/catalog.functions";
import {
  DIET_COLUMNS,
  normalizeSearchTerm,
  validateSearchPageInput,
  type DietFilter,
  type SearchPageInput,
} from "@/lib/search-input";
import { clampPage, pageOffset } from "@/lib/pagination";
import { resolveSingleStoreId, storeScopeOr } from "@/lib/store-resolver";

export type { SearchPageInput };

export type SearchPageResult = {
  products: Product[];
  total: number;
  page: number;
  pageSize: number;
  source: "rpc" | "fallback";
};

export type PopularSearchesResult = {
  terms: { term: string; count: number }[];
  source: "rpc" | "none";
};

type Db = ReturnType<typeof publicDb>;

/** Página via PostgREST quando a RPC da migration 0010 ainda não existe. */
async function fallbackPage(
  db: Db,
  input: SearchPageInput,
): Promise<{ products: Product[]; total: number; page: number }> {
  const storeId = await resolveSingleStoreId(db).catch(() => null);
  if (!storeId) throw new Error("Busca indisponível no momento. Tente novamente.");
  const run = (select: string, offset: number, scoped = true) => {
    let query = db
      .from("products")
      .select(select as typeof PRODUCT_SELECT_FASE17, { count: "exact" })
      .eq("active", true)
      .eq("status", "active");
    if (scoped) query = query.or(storeScopeOr(storeId));
    if (input.cats.length) query = query.in("category_slug", input.cats);
    if (input.brands.length) query = query.in("brand", input.brands);
    if (input.subcats.length) query = query.in("subcategory", input.subcats);
    if (input.units.length) query = query.in("unit", input.units);
    if (input.min != null) query = query.gte("price", input.min);
    if (input.max != null) query = query.lte("price", input.max);
    // Oferta = old_price preenchido: a constraint do banco (0000) garante
    // old_price > price quando não nulo, e o PostgREST não compara colunas.
    if (input.offers) query = query.not("old_price", "is", null);
    if (input.available) query = query.or("stock.is.null,stock.gt.0");
    for (const diet of input.diets as DietFilter[]) query = query.eq(DIET_COLUMNS[diet], true);
    // Cada palavra precisa aparecer em algum campo (or por palavra, AND entre elas).
    const tokens = input.q
      .replace(/[%_,()\\"]/g, " ")
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 5);
    for (const token of tokens) {
      const like = `%${token}%`;
      query = query.or(
        `name.ilike.${like},brand.ilike.${like},sku.ilike.${like},ean.ilike.${like},` +
          `category_slug.ilike.${like},subcategory.ilike.${like}`,
      );
    }
    const ordered =
      input.sort === "price-asc"
        ? query.order("price", { ascending: true }).order("id")
        : input.sort === "price-desc"
          ? query.order("price", { ascending: false }).order("id")
          : input.sort === "name"
            ? query.order("name", { ascending: true }).order("id")
            : input.sort === "discount"
              ? query.order("old_price", { ascending: false, nullsFirst: false }).order("id")
              : // relevance/popularity sem RPC: ordem estável por id.
                query.order("id");
    return ordered.range(offset, offset + input.pageSize - 1);
  };

  const runWithLegacyFallback = async (offset: number) => {
    let result = await run(PRODUCT_SELECT_FASE17, offset);
    if (result.error) {
      // Migration 0008 pendente neste ambiente: select legado, como no catálogo.
      const legacy = await run(PRODUCT_SELECT_LEGACY, offset, false);
      if (!legacy.error) result = legacy;
    }
    return result;
  };
  let result = await runWithLegacyFallback(pageOffset(input.page, input.pageSize));
  if (result.error) {
    // Erro do fallback NÃO é "0 resultados": propaga para a UI mostrar
    // falha + tentar de novo, em vez de fingir catálogo vazio.
    console.error("searchCatalogPage fallback", redactForLog(result.error));
    throw new Error("Busca indisponível no momento. Tente novamente.");
  }
  const total = result.count ?? 0;
  const page = clampPage(input.page, total, input.pageSize);
  if (page !== input.page && total > 0) {
    result = await runWithLegacyFallback(pageOffset(page, input.pageSize));
    if (result.error) {
      console.error("searchCatalogPage fallback clamp", redactForLog(result.error));
      throw new Error("Busca indisponível no momento. Tente novamente.");
    }
  }
  return {
    products: (result.data as unknown as CatalogProductRow[]).map((r) => mapCatalogProduct(r)),
    total,
    page,
  };
}

/**
 * Rate-limit leve da busca pública: reusa o `AssistantRateLimiter`
 * (janela deslizante em memória por isolate). O RPC persistente
 * `checkout_rate_limit` NÃO é reutilizável aqui sem migration: a CHECK de
 * `checkout_attempts.action` só aceita ações do checkout. Limite generoso
 * (autocomplete com debounce + paginação) só para conter scraping em
 * rajada; sem `cf-connecting-ip` confiável não há chave por cliente e a
 * busca não é bloqueada (balde global derrubaria a loja inteira).
 */
const SEARCH_RATE_LIMIT = 300;
const SEARCH_RATE_WINDOW_MS = 60_000;
let searchLimiter: { allow: (key: string) => boolean } | null = null;

async function assertSearchRateLimit(): Promise<void> {
  const ip = getRequestHeader("cf-connecting-ip");
  if (!ip) return;
  if (!searchLimiter) {
    const { AssistantRateLimiter } = await import("@/lib/assistant-core");
    searchLimiter = new AssistantRateLimiter(SEARCH_RATE_LIMIT, SEARCH_RATE_WINDOW_MS);
  }
  // Chave é só o IP em memória do isolate; nada é gravado nem logado.
  if (!searchLimiter.allow(ip))
    throw new Error("Muitas buscas em pouco tempo. Aguarde um instante e tente de novo.");
}

/**
 * Busca paginada do catálogo (ver cabeçalho: RPC, com fallback pré-migration).
 * Residual conhecido: a RPC `search_products` (0010) não recebe loja e não
 * filtra store_id; com loja única não vaza, mas antes de uma segunda loja
 * ela precisa de parâmetro/escopo (Etapa SaaS seguinte). O fallback
 * PostgREST já é escopado eq-ou-NULL.
 */
export const searchCatalogPage = createServerFn({ method: "GET" })
  .inputValidator((d: SearchPageInput) => validateSearchPageInput(d))
  .handler(async ({ data: input }): Promise<SearchPageResult> => {
    await assertSearchRateLimit();
    const db = publicDb();
    const rpcPage = async (page: number) =>
      db.rpc("search_products", {
        _q: input.q,
        _cats: input.cats,
        _brands: input.brands,
        _subcats: input.subcats,
        _units: input.units,
        _min: input.min ?? null,
        _max: input.max ?? null,
        _offers: input.offers,
        _available: input.available,
        _diets: input.diets,
        _sort: input.sort,
        _limit: input.pageSize,
        _offset: pageOffset(page, input.pageSize),
      });
    try {
      const { data: rows, error } = await rpcPage(input.page);
      if (!error && rows) {
        if (rows.length > 0) {
          return {
            page: input.page,
            pageSize: input.pageSize,
            products: rows.map((r) => ({
              ...mapCatalogProduct(r),
              popularity: Number(r.popularity ?? 0),
            })),
            total: Number(rows[0]?.total_count ?? 0),
            source: "rpc",
          };
        }
        if (input.page === 1) {
          return {
            page: 1,
            pageSize: input.pageSize,
            products: [],
            total: 0,
            source: "rpc",
          };
        }
        // Página além do total: RPC devolve zero linhas e perde total_count.
        // Sonda a primeira linha para descobrir o total e busca a última válida.
        const probe = await db.rpc("search_products", {
          _q: input.q,
          _cats: input.cats,
          _brands: input.brands,
          _subcats: input.subcats,
          _units: input.units,
          _min: input.min ?? null,
          _max: input.max ?? null,
          _offers: input.offers,
          _available: input.available,
          _diets: input.diets,
          _sort: input.sort,
          _limit: 1,
          _offset: 0,
        });
        if (!probe.error && probe.data) {
          const total = Number(probe.data[0]?.total_count ?? 0);
          const page = clampPage(input.page, total, input.pageSize);
          if (total === 0) {
            return { page: 1, pageSize: input.pageSize, products: [], total: 0, source: "rpc" };
          }
          const last = await rpcPage(page);
          if (!last.error && last.data) {
            return {
              page,
              pageSize: input.pageSize,
              products: last.data.map((r) => ({
                ...mapCatalogProduct(r),
                popularity: Number(r.popularity ?? 0),
              })),
              total,
              source: "rpc",
            };
          }
          console.error("search_products clamp", redactForLog(last.error));
        } else {
          console.error("search_products probe", redactForLog(probe.error));
        }
      } else {
        // RPC ausente (migration 0010 pendente) ou erro: fallback paginado.
        console.error("search_products", redactForLog(error));
      }
    } catch (e) {
      console.error("search_products", redactForLog(e));
    }
    const fallback = await fallbackPage(db, input);
    return { pageSize: input.pageSize, ...fallback, source: "fallback" };
  });

/** Termos mais buscados (agregado sem PII); vazio enquanto a 0010 não roda. */
export const getPopularSearches = createServerFn({ method: "GET" }).handler(
  async (): Promise<PopularSearchesResult> => {
    try {
      const { data: rows, error } = await publicDb().rpc("popular_search_terms", { _limit: 8 });
      if (error || !rows) {
        console.error("popular_search_terms", redactForLog(error));
        return { terms: [], source: "none" };
      }
      return {
        terms: rows.map((r) => ({ term: r.term, count: Number(r.count) })),
        source: "rpc",
      };
    } catch (e) {
      console.error("popular_search_terms", redactForLog(e));
      return { terms: [], source: "none" };
    }
  },
);

/** Registra um termo buscado (contagem agregada, sem PII). Nunca lança. */
export const recordSearchTerm = createServerFn({ method: "POST" })
  .inputValidator((d: { term: string }) => ({ term: normalizeSearchTerm(d?.term) }))
  .handler(async ({ data }): Promise<{ recorded: boolean }> => {
    if (!data.term) return { recorded: false };
    try {
      const { data: recorded, error } = await publicDb().rpc("record_search_term", {
        _term: data.term,
      });
      if (error) {
        console.error("record_search_term", redactForLog(error));
        return { recorded: false };
      }
      return { recorded: recorded === true };
    } catch (e) {
      console.error("record_search_term", redactForLog(e));
      return { recorded: false };
    }
  });
