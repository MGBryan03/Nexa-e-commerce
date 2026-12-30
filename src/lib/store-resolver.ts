import { STORE_SLUG } from "@/config/store";

/**
 * Loja única no servidor (Etapa 1a): o escopo comercial é resolvido aqui,
 * pelo slug do ambiente do servidor (`STORE_SLUG`, depois
 * `VITE_STORE_SLUG`, depois o padrão do código) — nunca por `store_id`
 * enviado pelo cliente. Falha fechada: slug sem loja ativa, duplicado ou
 * erro de leitura recusa o escopo em vez de cair para "todas as lojas".
 * Linhas legadas com `store_id NULL` continuam aplicáveis à loja única
 * (eq-ou-NULL) até a Etapa 1b/contract; linha de outra loja, nunca.
 */
export function singleStoreSlug(env?: Record<string, string | undefined>): string {
  const source = env ?? (typeof process !== "undefined" ? process.env : {});
  const slug = (source["STORE_SLUG"] ?? source["VITE_STORE_SLUG"] ?? "").trim().toLowerCase();
  return /^[a-z0-9-]{1,80}$/.test(slug) ? slug : STORE_SLUG;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Filtro PostgREST eq-ou-NULL; storeId inválido é erro, nunca interpolado. */
export function storeScopeOr(storeId: string): string {
  if (!UUID.test(storeId)) throw new Error("Loja inválida para o escopo comercial.");
  return `store_id.eq.${storeId},store_id.is.null`;
}

export function isStoreScopedRow(rowStoreId: string | null | undefined, storeId: string): boolean {
  return rowStoreId == null || rowStoreId === storeId;
}

interface LooseResult<T = unknown> {
  data: T | null;
  error: { code?: string; message?: string } | null;
}
interface LooseQuery<T = unknown> extends PromiseLike<LooseResult<T>> {
  select(columns?: string): LooseQuery<T>;
  eq(column: string, value: unknown): LooseQuery<T>;
  limit(count: number): LooseQuery<T>;
}
interface LooseDb {
  from<T = unknown>(table: string): LooseQuery<T>;
}

export const SINGLE_STORE_UNAVAILABLE =
  "Loja não identificada no servidor. Tente novamente em instantes.";

export async function resolveSingleStoreId(
  db: unknown,
  env?: Record<string, string | undefined>,
): Promise<string> {
  const slug = singleStoreSlug(env);
  const { data, error } = await (db as LooseDb)
    .from<{ id: string; slug: string; active?: boolean | null }[]>("stores")
    .select("id, slug, active")
    .eq("slug", slug)
    .limit(2);
  if (error || !data || data.length !== 1 || data[0]!.active === false || !UUID.test(data[0]!.id))
    throw new Error(SINGLE_STORE_UNAVAILABLE);
  return data[0]!.id;
}

/** Variante que devolve null em vez de lançar (leituras públicas com erro honesto). */
export async function tryResolveSingleStoreId(
  db: unknown,
  env?: Record<string, string | undefined>,
): Promise<string | null> {
  try {
    return await resolveSingleStoreId(db, env);
  } catch {
    return null;
  }
}
