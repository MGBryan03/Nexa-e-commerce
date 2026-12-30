/**
 * Recência do cache de catálogo.
 *
 * `updatedAt` do banco manda quando os dois lados têm timestamp: resposta
 * antiga que chega depois não sobrescreve produto mais novo. Sem timestamp
 * comparável, o registro buscado depois vence. TTL curto só agenda
 * revalidação; preço/estoque finais continuam sendo do servidor no pedido.
 */

export const CATALOG_CACHE_TTL_MS = 60_000;
export const CATALOG_MISSING_TTL_MS = 60_000;

export interface CacheableProduct {
  id: string;
  updatedAt?: string | null | undefined;
  /** Carimbo da disponibilidade comercial (0037). */
  availabilityUpdatedAt?: string | null | undefined;
}

export function productUpdatedAtMs(product: CacheableProduct): number | null {
  // Disponibilidade muda sem edição cadastral (reserva/bloqueio):
  // o carimbo dela também invalida o cache, senão um esgotado
  // antigo venceria o disponível novo (e vice-versa).
  const stamps = [product.updatedAt, product.availabilityUpdatedAt]
    .map((v) => (v ? Date.parse(v) : NaN))
    .filter((ms) => Number.isFinite(ms));
  return stamps.length ? Math.max(...stamps) : null;
}

/** True quando `incoming` deve substituir `existing`. */
export function shouldReplaceCachedProduct<T extends CacheableProduct>(
  existing: T | undefined,
  incoming: T,
  existingFetchedAt = 0,
  incomingFetchedAt = Date.now(),
): boolean {
  if (!existing) return true;
  const existingUpdated = productUpdatedAtMs(existing);
  const incomingUpdated = productUpdatedAtMs(incoming);
  if (existingUpdated != null && incomingUpdated != null) {
    if (incomingUpdated !== existingUpdated) return incomingUpdated > existingUpdated;
    return incomingFetchedAt >= existingFetchedAt;
  }
  if (incomingUpdated != null && existingUpdated == null) return true;
  if (incomingUpdated == null && existingUpdated != null) {
    // Registro sem timestamp só vence se foi buscado depois do conhecido.
    return incomingFetchedAt > existingFetchedAt;
  }
  return incomingFetchedAt >= existingFetchedAt;
}

export function fresherProduct<T extends CacheableProduct>(
  existing: T | undefined,
  incoming: T,
  existingFetchedAt = 0,
  incomingFetchedAt = Date.now(),
): T {
  return shouldReplaceCachedProduct(existing, incoming, existingFetchedAt, incomingFetchedAt)
    ? incoming
    : (existing as T);
}

/**
 * Destaques do root + cache hidratado: por ID fica o registro mais recente,
 * não simplesmente o destaque antigo.
 */
export function mergeCatalogProducts<T extends CacheableProduct>(
  highlights: readonly T[],
  cached: Iterable<T>,
  cachedFetchedAt: (id: string) => number = () => Date.now(),
): T[] {
  const map = new Map<string, T>();
  for (const product of highlights) map.set(product.id, product);
  for (const product of cached) {
    const existing = map.get(product.id);
    map.set(product.id, fresherProduct(existing, product, 0, cachedFetchedAt(product.id)));
  }
  return [...map.values()];
}

export function isCacheEntryStale(
  fetchedAt: number | undefined,
  now = Date.now(),
  ttlMs = CATALOG_CACHE_TTL_MS,
): boolean {
  return fetchedAt == null || now - fetchedAt >= ttlMs;
}

export function isMissingExpired(
  markedAt: number | undefined,
  now = Date.now(),
  ttlMs = CATALOG_MISSING_TTL_MS,
): boolean {
  return markedAt == null || now - markedAt >= ttlMs;
}
