/** Paginação coerente: página pedida fora do intervalo cai na última válida. */

export function totalPages(total: number, pageSize: number): number {
  const size = Math.max(1, Math.floor(pageSize) || 1);
  return Math.max(1, Math.ceil(Math.max(0, Math.floor(total) || 0) / size));
}

export function clampPage(page: number, total: number, pageSize: number): number {
  const requested = Math.max(1, Math.floor(page) || 1);
  return Math.min(requested, totalPages(total, pageSize));
}

export function pageOffset(page: number, pageSize: number): number {
  return (Math.max(1, Math.floor(page) || 1) - 1) * Math.max(1, Math.floor(pageSize) || 1);
}
