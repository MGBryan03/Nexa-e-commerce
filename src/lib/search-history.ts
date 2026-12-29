/**
 * Histórico de buscas local (localStorage) — regras puras com storage injetável
 * para teste. Guarda termo, contagem real de repetições e recência; a lista
 * exibida é a mais recente primeiro, sem duplicar por acento/caixa, máx. 10.
 */
import { normalize } from "./catalog-search";

export const SEARCH_HISTORY_KEY = "nexxa:search-history";
export const SEARCH_HISTORY_MAX = 10;

export type SearchHistoryStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export type SearchHistoryEntry = { term: string; count: number; updatedAt: number };

/** Fallback em memória quando não há localStorage (SSR/privacidade). */
const memory = new Map<string, string>();
const memoryStorage: SearchHistoryStorage = {
  getItem: (k) => memory.get(k) ?? null,
  setItem: (k, v) => void memory.set(k, v),
  removeItem: (k) => void memory.delete(k),
};

function defaultStorage(): SearchHistoryStorage {
  try {
    if (typeof localStorage !== "undefined") return localStorage;
  } catch {
    /* acesso negado: cai para memória */
  }
  return memoryStorage;
}

const isStorage = (v: unknown): v is SearchHistoryStorage =>
  !!v && typeof v === "object" && typeof (v as SearchHistoryStorage).getItem === "function";

function readEntries(storage: SearchHistoryStorage): SearchHistoryEntry[] {
  let raw: string | null;
  try {
    raw = storage.getItem(SEARCH_HISTORY_KEY);
  } catch {
    return [];
  }
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: SearchHistoryEntry[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    // Aceita o formato atual ({term,count,updatedAt}) e legado (só strings).
    const term =
      typeof item === "string"
        ? item
        : item && typeof item === "object" && typeof item.term === "string"
          ? item.term
          : null;
    if (!term?.trim()) continue;
    const key = normalize(term);
    if (seen.has(key)) continue;
    seen.add(key);
    const count =
      item && typeof item === "object" && typeof item.count === "number" && item.count > 0
        ? Math.floor(item.count)
        : 1;
    const updatedAt =
      item && typeof item === "object" && typeof item.updatedAt === "number" ? item.updatedAt : 0;
    out.push({ term: term.trim(), count, updatedAt });
    if (out.length >= SEARCH_HISTORY_MAX) break;
  }
  return out;
}

function writeEntries(storage: SearchHistoryStorage, entries: SearchHistoryEntry[]) {
  try {
    storage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(entries.slice(0, SEARCH_HISTORY_MAX)));
  } catch {
    /* quota/privacidade: histórico é descartável, nunca quebra a busca */
  }
}

/** Termos recentes, mais recente primeiro. */
export function listSearchHistory(storage: SearchHistoryStorage = defaultStorage()): string[] {
  return readEntries(storage).map((e) => e.term);
}

/**
 * Registra uma busca: termo repetido (ignorando acento/caixa/espaços) sobe
 * para o topo e soma na contagem, sem duplicar. Retorna a lista atualizada.
 */
export function addSearchHistory(
  term: string,
  storage: SearchHistoryStorage = defaultStorage(),
): string[] {
  const clean = term.trim().replace(/\s+/g, " ");
  const entries = readEntries(storage);
  if (clean.length < 2) return entries.map((e) => e.term);
  const key = normalize(clean);
  const existing = entries.find((e) => normalize(e.term) === key);
  const next: SearchHistoryEntry[] = [
    { term: clean, count: (existing?.count ?? 0) + 1, updatedAt: Date.now() },
    ...entries.filter((e) => normalize(e.term) !== key),
  ].slice(0, SEARCH_HISTORY_MAX);
  writeEntries(storage, next);
  return next.map((e) => e.term);
}

/** Remove um termo (ignorando acento/caixa). Retorna a lista atualizada. */
export function removeSearchHistory(
  term: string,
  storage: SearchHistoryStorage = defaultStorage(),
): string[] {
  const key = normalize(term);
  const next = readEntries(storage).filter((e) => normalize(e.term) !== key);
  writeEntries(storage, next);
  return next.map((e) => e.term);
}

/** Apaga todo o histórico. */
export function clearSearchHistory(storage: SearchHistoryStorage = defaultStorage()): string[] {
  try {
    storage.removeItem(SEARCH_HISTORY_KEY);
  } catch {
    /* idem */
  }
  return [];
}

/**
 * Buscas mais repetidas deste aparelho, pela contagem real registrada
 * (empate: mais recente primeiro). Sem histórico, lista vazia — nada inventado.
 */
export function popularLocalSearches(
  limit: number | SearchHistoryStorage = 5,
  storage: SearchHistoryStorage = defaultStorage(),
): { term: string; count: number }[] {
  const [max, store] = isStorage(limit) ? [5, limit] : [limit, storage];
  if (max <= 0) return [];
  return readEntries(store)
    .map((e, i) => ({ ...e, i }))
    .sort((a, b) => b.count - a.count || a.i - b.i)
    .slice(0, max)
    .map(({ term, count }) => ({ term, count }));
}

/** Apelidos curtos para a UI. */
export const getSearchHistory = listSearchHistory;
export const popularLocal = popularLocalSearches;
