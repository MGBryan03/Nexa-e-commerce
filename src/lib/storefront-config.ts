import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { DEFAULT_STOREFRONT_CONFIG, type StorefrontConfig } from "@/lib/fase26-29-core";
import { getPublishedStorefrontConfig } from "@/lib/fase26-29.functions";

/**
 * Fase 27 — configuração vigente do editor visual na vitrine.
 * Sem versão publicada (ou sem a migration 0038), o padrão Mercado
 * Matos vale e nada muda visualmente.
 */
export function usePublishedStorefront(): { config: StorefrontConfig; version: number | null } {
  const fn = useServerFn(getPublishedStorefrontConfig);
  const query = useQuery({
    queryKey: ["storefront", "published-config"],
    queryFn: () => fn(),
    staleTime: 60_000,
    retry: false,
  });
  return {
    config: query.data?.config ?? DEFAULT_STOREFRONT_CONFIG,
    version: query.data?.version ?? null,
  };
}
