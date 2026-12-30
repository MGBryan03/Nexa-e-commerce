import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { rootRouteId, useMatch } from "@tanstack/react-router";
import type { Category, Product, StoreBranding } from "@/data/products";
import type { Catalog } from "@/lib/catalog.functions";
import { getProductsByIds } from "@/lib/catalog.functions";
import { DEFAULT_DELIVERY, type DeliveryConfig } from "@/lib/delivery";
import {
  CATALOG_CACHE_TTL_MS,
  isCacheEntryStale,
  isMissingExpired,
  mergeCatalogProducts,
  shouldReplaceCachedProduct,
} from "@/lib/catalog-cache";

const EMPTY: Catalog = { products: [], categories: [] };

/**
 * Cache único de produtos conhecidos nesta sessão (Fase 37).
 * O root carrega só destaques; busca/categoria/produto registram o que
 * paginaram e `ensureProductsByIds` hidrata carrinho/favoritos/listas/
 * despensa/receitas por IDs. `useCatalog().products` = destaques + cache
 * (nunca o catálogo inteiro de uma vez) e `byId` lê do mesmo cache —
 * uma fonte só, sem divergência de preço/estoque entre telas.
 */
const cache = new Map<string, { product: Product; fetchedAt: number }>();
/** IDs ausentes e quando foram marcados; expiram para poder revalidar. */
const missing = new Map<string, number>();
const inflight = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();
let version = 0;

function emit() {
  version += 1;
  for (const l of listeners) l();
}

/** Registra produtos vindos de qualquer página/busca no cache único. */
export function registerProducts(products: Product[], fetchedAt = Date.now()) {
  let changed = false;
  for (const p of products) {
    const existing = cache.get(p.id);
    if (shouldReplaceCachedProduct(existing?.product, p, existing?.fetchedAt ?? 0, fetchedAt)) {
      if (existing?.product !== p) changed = true;
      cache.set(p.id, { product: p, fetchedAt });
    } else if (existing && fetchedAt > existing.fetchedAt) {
      // Resposta antiga não troca o dado, mas confirma que revalidamos.
      cache.set(p.id, { product: existing.product, fetchedAt });
    }
    if (missing.delete(p.id)) changed = true;
  }
  if (changed) emit();
}

export const isKnownMissing = (id: string) => missing.has(id) && !isMissingExpired(missing.get(id));

/**
 * Hidrata os IDs que faltam (dedupe de pedidos simultâneos, teto no
 * servidor). Resolve mesmo em erro de rede — nesse caso nada vira
 * "missing" (não apaga carrinho/favorito por falha passageira).
 */
export function ensureProductsByIds(ids: string[]): Promise<void> {
  const now = Date.now();
  const wanted = [...new Set(ids)].filter((id) => {
    if (!id) return false;
    if (missing.has(id) && !isMissingExpired(missing.get(id), now)) return false;
    const entry = cache.get(id);
    return !entry || isCacheEntryStale(entry.fetchedAt, now);
  });
  if (!wanted.length) return Promise.resolve();
  const pending = wanted.filter((id) => !inflight.has(id));
  if (pending.length) {
    const request = (async () => {
      try {
        const { products } = await getProductsByIds({ data: { ids: pending } });
        const found = new Set(products.map((p) => p.id));
        registerProducts(products);
        let changed = false;
        for (const id of pending)
          if (!found.has(id)) {
            // Ausência confirmada remove o registro velho; expira p/ revalidar.
            if (cache.delete(id)) changed = true;
            missing.set(id, Date.now());
            changed = true;
          }
        if (changed) emit();
      } catch {
        /* rede: mantém desconhecido, tenta de novo na próxima chamada */
      } finally {
        for (const id of pending) inflight.delete(id);
      }
    })();
    for (const id of pending) inflight.set(id, request);
  }
  return Promise.all(wanted.map((id) => inflight.get(id))).then(() => undefined);
}

/** Hidrata IDs ao montar/mudar (carrinho, favoritos, listas, receitas…). */
export function useEnsureProducts(ids: (string | undefined | null)[]) {
  const key = [...new Set(ids.filter((i): i is string => !!i))].sort().join(",");
  useEffect(() => {
    if (!key) return;
    const ids = key.split(",");
    void ensureProductsByIds(ids);
    const timer = window.setTimeout(() => void ensureProductsByIds(ids), CATALOG_CACHE_TTL_MS);
    return () => window.clearTimeout(timer);
  }, [key]);
}

function useCacheVersion() {
  return useSyncExternalStore(
    (onChange) => {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
    () => version,
    () => version,
  );
}

/**
 * Catálogo vindo do servidor (destaques da rota raiz + cache hidratado).
 * Use este hook em vez de importar listas estáticas de produtos.
 * `ready` é falso enquanto os dados ainda não chegaram (ex.: telas de erro ou recarga).
 */
export function useCatalog() {
  // Lê explicitamente os dados da rota raiz (não da página atual); undefined se ainda não carregou.
  const data = useMatch({ from: rootRouteId, shouldThrow: false })?.loaderData as
    Catalog | undefined;
  const cacheVersion = useCacheVersion();
  const highlights: Product[] = data?.products ?? EMPTY.products;
  const categories: Category[] = data?.categories ?? EMPTY.categories;
  const categoryCounts = data?.categoryCounts;
  const ready = !!data && !data.error;
  const failed = !!data?.error;
  return useMemo(() => {
    void cacheVersion;
    const products = mergeCatalogProducts(
      highlights,
      [...cache.values()].map((entry) => entry.product),
      (id) => cache.get(id)?.fetchedAt ?? Date.now(),
    );
    const map = new Map(products.map((p) => [p.id, p]));
    const byId = (id: string): Product | undefined => map.get(id);
    return { products, highlights, categories, categoryCounts, byId, ready, failed };
  }, [highlights, categories, categoryCounts, ready, failed, cacheVersion]);
}

/** Marca da loja (Fase 17) vinda da tabela `stores`; undefined antes da migration 0008. */
export function useStoreBranding(): StoreBranding | undefined {
  const data = useMatch({ from: rootRouteId, shouldThrow: false })?.loaderData as
    Catalog | undefined;
  return data?.store;
}

/** Configuração de entrega vinda do banco (carregada com o catálogo). */
export function useDeliveryConfig(): DeliveryConfig {
  const data = useMatch({ from: rootRouteId, shouldThrow: false })?.loaderData as
    Catalog | undefined;
  return data?.delivery ?? DEFAULT_DELIVERY;
}

/**
 * Busca de produtos para seletores (despensa/listas/recorrência/admin):
 * paginada no servidor a partir de 2 letras, registrando no cache único.
 * Termo curto = só o que já está no cache (destaques/hidratados).
 */
export function useProductSearch(term: string, limit = 8): Product[] {
  const { products } = useCatalog();
  const query = term.trim();
  const [remote, setRemote] = useState<Product[]>([]);
  useEffect(() => {
    if (query.length < 2) {
      setRemote([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void import("@/lib/search.functions")
        .then(({ searchCatalogPage }) =>
          searchCatalogPage({
            data: {
              q: query,
              cats: [],
              subcats: [],
              brands: [],
              units: [],
              offers: false,
              available: false,
              diets: [],
              sort: "relevance",
              page: 1,
              pageSize: limit,
            },
          }),
        )
        .then((page) => {
          if (cancelled) return;
          registerProducts(page.products);
          setRemote(page.products);
        })
        .catch(() => {
          if (!cancelled) setRemote([]);
        });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, limit]);
  if (query.length < 2) return [];
  if (remote.length) return remote.slice(0, limit);
  const lower = query.toLowerCase();
  return products.filter((p) => p.name.toLowerCase().includes(lower)).slice(0, limit);
}
