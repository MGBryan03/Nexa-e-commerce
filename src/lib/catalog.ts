import { useMemo } from "react";
import { rootRouteId, useMatch } from "@tanstack/react-router";
import type { Category, Product, StoreBranding } from "@/data/products";
import type { Catalog } from "@/lib/catalog.functions";
import { DEFAULT_DELIVERY, type DeliveryConfig } from "@/lib/delivery";

const EMPTY: Catalog = { products: [], categories: [] };

/**
 * Catálogo vindo do servidor (carregado uma vez pela rota raiz).
 * Use este hook em vez de importar listas estáticas de produtos.
 * `ready` é falso enquanto os dados ainda não chegaram (ex.: telas de erro ou recarga).
 */
export function useCatalog() {
  // Lê explicitamente os dados da rota raiz (não da página atual); undefined se ainda não carregou.
  const data = useMatch({ from: rootRouteId, shouldThrow: false })?.loaderData as
    Catalog | undefined;
  const products: Product[] = data?.products ?? EMPTY.products;
  const categories: Category[] = data?.categories ?? EMPTY.categories;
  const ready = !!data?.products && !data.error;
  const failed = !!data?.error;
  return useMemo(() => {
    const map = new Map(products.map((p) => [p.id, p]));
    const byId = (id: string): Product | undefined => map.get(id);
    return { products, categories, byId, ready, failed };
  }, [products, categories, ready, failed]);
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
