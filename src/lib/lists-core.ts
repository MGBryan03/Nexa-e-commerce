/**
 * Regras puras da Fase 30 (favoritos e listas de compras): sem banco,
 * sem navegador. O hook em `lists.ts` cuida de localStorage/Supabase e
 * chama estas funções para merge, estimativa e disponibilidade.
 *
 * Contrato de merge (visitante -> conta, idempotente):
 * - favoritos: união por produto; consentimento de alerta é OR (quem ligou
 *   num aparelho não perde o consentimento no outro); preço/criação ficam
 *   com o favorito mais antigo.
 * - listas: casam por `clientKey`; itens casam por `clientKey` e, na falta,
 *   por produto/nome manual. Quantidade é o MAIOR valor, nunca a soma —
 *   repetir o merge (ex.: caiu a rede no meio) não infla a lista.
 * - nome/arquivamento/compartilhamento da conta vencem os do visitante.
 */
import type { Product } from "@/data/products";
import { suggestSubstitutions, type SubstitutionSuggestion } from "@/lib/cart-core";

export type { SubstitutionSuggestion };

export const MAX_LIST_QTY = 999;
export const MAX_LIST_NAME = 80;
export const MAX_MANUAL_NAME = 120;
export const MAX_ITEM_NOTE = 280;

export type FavoriteEntry = {
  productId: string;
  /** Consentimento p/ alerta de volta ao estoque (só consentimento, sem envio). */
  notifyBackInStock: boolean;
  /** Consentimento p/ alerta de queda de preço (só consentimento, sem envio). */
  notifyPriceDrop: boolean;
  /** Preço ao favoritar; null quando desconhecido (nunca inventado). */
  priceAtFavorite: number | null;
  createdAt: string;
};

export type ShoppingListItem = {
  id: string;
  listId: string;
  /** Produto do catálogo XOR `manualName` — exatamente um dos dois. */
  productId: string | null;
  manualName: string | null;
  quantity: number;
  note: string | null;
  completed: boolean;
  /** Chave gerada no aparelho; idempotência do merge visitante -> conta. */
  clientKey: string;
  createdAt: string;
  updatedAt: string;
};

export type ShoppingList = {
  id: string;
  name: string;
  archivedAt: string | null;
  /** Link de compartilhamento ligado? O token/hash nunca aparece aqui. */
  shareEnabled: boolean;
  clientKey: string;
  createdAt: string;
  updatedAt: string;
  items: ShoppingListItem[];
};

export type ListsState = { favorites: FavoriteEntry[]; lists: ShoppingList[] };

export const EMPTY_LISTS_STATE: ListsState = { favorites: [], lists: [] };

/** Entrada de item vinda da UI (receita, pedido, despensa, digitação). */
export type ListItemInput = {
  productId?: string | null | undefined;
  manualName?: string | null | undefined;
  quantity?: number | undefined;
  note?: string | null | undefined;
  completed?: boolean | undefined;
  clientKey?: string | undefined;
};

export type NormalizedItemInput = {
  productId: string | null;
  manualName: string | null;
  quantity: number;
  note: string | null;
  completed: boolean;
  clientKey: string | undefined;
};

export function clampListQty(n: number): number {
  return Math.max(1, Math.min(MAX_LIST_QTY, Math.round(n) || 1));
}

const cleanText = (v: string | null | undefined, max: number): string | null => {
  const t = (v ?? "").replace(/\s+/g, " ").trim().slice(0, max).trim();
  return t ? t : null;
};

/** Nome de lista válido ou null (vazio depois de limpar). */
export const normalizeListName = (name: string | null | undefined): string | null =>
  cleanText(name, MAX_LIST_NAME);

export const normalizeManualName = (name: string | null | undefined): string | null =>
  cleanText(name, MAX_MANUAL_NAME);

export const normalizeItemNote = (note: string | null | undefined): string | null =>
  cleanText(note, MAX_ITEM_NOTE);

/**
 * Valida/normaliza uma entrada de item: produto XOR manual.
 * Devolve null quando não há produto nem nome manual utilizável.
 * Se os dois vierem, o produto vence (nome manual é descartado).
 */
export function normalizeItemInput(input: ListItemInput): NormalizedItemInput | null {
  const productId = cleanText(input.productId, 200);
  const manualName = productId ? null : normalizeManualName(input.manualName);
  if (!productId && !manualName) return null;
  return {
    productId,
    manualName,
    quantity: clampListQty(input.quantity ?? 1),
    note: normalizeItemNote(input.note),
    completed: input.completed ?? false,
    clientKey: cleanText(input.clientKey, 128) ?? undefined,
  };
}

const normKeyText = (v: string) =>
  v
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/** Identidade "de conteúdo" do item: mesmo produto ou mesmo nome manual. */
export function itemContentKey(item: {
  productId: string | null;
  manualName: string | null;
}): string {
  return item.productId ? `p:${item.productId}` : `m:${normKeyText(item.manualName ?? "")}`;
}

/** "Mercado" -> "Mercado (cópia)", respeitando o tamanho máximo do nome. */
export function duplicateListName(name: string): string {
  const suffix = " (cópia)";
  const base = normalizeListName(name) ?? "Lista";
  return `${base.slice(0, MAX_LIST_NAME - suffix.length).trim()}${suffix}`;
}

// ---------------------------------------------------------------- merge

/** União de favoritos por produto (ver contrato no topo do arquivo). */
export function mergeFavorites(a: FavoriteEntry[], b: FavoriteEntry[]): FavoriteEntry[] {
  const map = new Map<string, FavoriteEntry>();
  for (const f of [...a, ...b]) {
    const cur = map.get(f.productId);
    if (!cur) {
      map.set(f.productId, { ...f });
      continue;
    }
    const older = f.createdAt < cur.createdAt ? f : cur;
    map.set(f.productId, {
      productId: f.productId,
      notifyBackInStock: cur.notifyBackInStock || f.notifyBackInStock,
      notifyPriceDrop: cur.notifyPriceDrop || f.notifyPriceDrop,
      priceAtFavorite: older.priceAtFavorite ?? cur.priceAtFavorite ?? f.priceAtFavorite,
      createdAt: older.createdAt,
    });
  }
  return [...map.values()].sort(
    (x, y) => x.createdAt.localeCompare(y.createdAt) || x.productId.localeCompare(y.productId),
  );
}

function mergeOneItem(remote: ShoppingListItem, local: ShoppingListItem): ShoppingListItem {
  return {
    ...remote,
    quantity: Math.max(clampListQty(remote.quantity), clampListQty(local.quantity)),
    // Concluído só quando os dois lados concordam: merge não risca item
    // que ainda estava pendente na conta.
    completed: remote.completed && local.completed,
    note: remote.note ?? local.note,
    createdAt: remote.createdAt < local.createdAt ? remote.createdAt : local.createdAt,
    updatedAt: remote.updatedAt > local.updatedAt ? remote.updatedAt : local.updatedAt,
  };
}

/**
 * Junta itens de duas versões da mesma lista. Casa por clientKey e depois
 * por conteúdo (produto/nome manual), para o mesmo produto adicionado como
 * visitante e na conta virar um item só, com a maior quantidade.
 */
export function mergeListItems(
  remote: ShoppingListItem[],
  local: ShoppingListItem[],
): ShoppingListItem[] {
  const out: ShoppingListItem[] = [];
  const byClientKey = new Map<string, number>();
  const byContent = new Map<string, number>();
  const index = (item: ShoppingListItem, i: number) => {
    if (!byClientKey.has(item.clientKey)) byClientKey.set(item.clientKey, i);
    const ck = itemContentKey(item);
    if (!byContent.has(ck)) byContent.set(ck, i);
  };
  for (const item of remote) {
    const normalized = { ...item, quantity: clampListQty(item.quantity) };
    index(normalized, out.length);
    out.push(normalized);
  }
  for (const item of local) {
    const at = byClientKey.get(item.clientKey) ?? byContent.get(itemContentKey(item));
    if (at === undefined) {
      const normalized = { ...item, quantity: clampListQty(item.quantity) };
      index(normalized, out.length);
      out.push(normalized);
    } else {
      out[at] = mergeOneItem(out[at]!, item);
      index(out[at]!, at);
    }
  }
  return out;
}

/** Junta listas da conta com as do visitante (casa por clientKey). */
export function mergeLists(remote: ShoppingList[], local: ShoppingList[]): ShoppingList[] {
  const out: ShoppingList[] = remote.map((l) => ({ ...l, items: [...l.items] }));
  const byClientKey = new Map(out.map((l, i) => [l.clientKey, i]));
  for (const list of local) {
    const at = byClientKey.get(list.clientKey);
    if (at === undefined) {
      byClientKey.set(list.clientKey, out.length);
      out.push({ ...list, shareEnabled: false, items: [...list.items] });
    } else {
      const cur = out[at]!;
      out[at] = {
        ...cur, // nome, arquivamento e compartilhamento da conta vencem
        createdAt: cur.createdAt < list.createdAt ? cur.createdAt : list.createdAt,
        updatedAt: cur.updatedAt > list.updatedAt ? cur.updatedAt : list.updatedAt,
        items: mergeListItems(cur.items, list.items),
      };
    }
  }
  return out;
}

export function mergeListsState(remote: ListsState, local: ListsState): ListsState {
  return {
    favorites: mergeFavorites(remote.favorites, local.favorites),
    lists: mergeLists(remote.lists, local.lists),
  };
}

/**
 * Adiciona entradas a uma lista existente sem duplicar: item de mesmo
 * conteúdo mantém a maior quantidade (não soma), igual ao merge.
 * `makeItem` cria o item novo (id/clientKey/timestamps são do chamador).
 */
export function addInputsToItems(
  existing: ShoppingListItem[],
  inputs: NormalizedItemInput[],
  makeItem: (input: NormalizedItemInput) => ShoppingListItem,
): ShoppingListItem[] {
  const out = existing.map((i) => ({ ...i }));
  const byContent = new Map(out.map((i, idx) => [itemContentKey(i), idx]));
  for (const input of inputs) {
    const key = itemContentKey(input);
    const at = byContent.get(key);
    if (at === undefined) {
      byContent.set(key, out.length);
      out.push(makeItem(input));
    } else {
      const cur = out[at]!;
      out[at] = {
        ...cur,
        quantity: Math.max(clampListQty(cur.quantity), input.quantity),
        note: cur.note ?? input.note,
      };
    }
  }
  return out;
}

// ------------------------------------------------------- catálogo / preço

export type ItemAvailability = "ok" | "sold_out" | "inactive" | "not_in_catalog" | "manual";

/** Situação do item no catálogo atual. Item manual nunca está "indisponível". */
export function itemAvailability(
  item: Pick<ShoppingListItem, "productId" | "manualName">,
  byId: (id: string) => Product | undefined,
): ItemAvailability {
  if (!item.productId) return "manual";
  const product = byId(item.productId);
  if (!product) return "not_in_catalog";
  if (product.status === "inactive" || product.status === "archived") return "inactive";
  if (product.stock === 0) return "sold_out";
  return "ok";
}

export type UnavailableItem = {
  item: ShoppingListItem;
  reason: Exclude<ItemAvailability, "ok" | "manual">;
};

export function unavailableItems(
  items: ShoppingListItem[],
  byId: (id: string) => Product | undefined,
): UnavailableItem[] {
  const out: UnavailableItem[] = [];
  for (const item of items) {
    const reason = itemAvailability(item, byId);
    if (reason !== "ok" && reason !== "manual") out.push({ item, reason });
  }
  return out;
}

export type ListEstimate = {
  /** Soma (preço atual × quantidade) dos itens de produto precificáveis. */
  total: number;
  /** Igual ao total, só dos itens ainda não concluídos. */
  pendingTotal: number;
  pricedCount: number;
  /** Itens manuais: sem preço conhecido, fora da soma (nunca estimado). */
  manualCount: number;
  /** Produtos fora do catálogo atual: fora da soma. */
  unavailableCount: number;
};

/**
 * Estimativa da lista com preço ATUAL do catálogo (centavos inteiros).
 * Manual e fora-de-catálogo ficam fora da soma e são contados à parte,
 * para a UI dizer "total parcial" em vez de inventar preço.
 * Esgotado com preço conhecido entra na soma (é estimativa, não reserva).
 */
export function estimateList(
  items: ShoppingListItem[],
  byId: (id: string) => Product | undefined,
): ListEstimate {
  let totalCents = 0;
  let pendingCents = 0;
  let pricedCount = 0;
  let manualCount = 0;
  let unavailableCount = 0;
  for (const item of items) {
    if (!item.productId) {
      manualCount++;
      continue;
    }
    const product = byId(item.productId);
    if (!product || !(product.price > 0)) {
      unavailableCount++;
      continue;
    }
    const cents = Math.round(product.price * 100) * clampListQty(item.quantity);
    totalCents += cents;
    if (!item.completed) pendingCents += cents;
    pricedCount++;
  }
  return {
    total: totalCents / 100,
    pendingTotal: pendingCents / 100,
    pricedCount,
    manualCount,
    unavailableCount,
  };
}

export type AddableItem = { productId: string; quantity: number };

/**
 * O que da lista pode ir para o carrinho agora: produto disponível e não
 * concluído, quantidade limitada ao estoque conhecido (estoque desconhecido
 * não limita). O resto volta em `skipped` para a UI explicar, sem sumir.
 */
export function addableItems(
  items: ShoppingListItem[],
  byId: (id: string) => Product | undefined,
): { addable: AddableItem[]; skipped: ShoppingListItem[] } {
  const addable: AddableItem[] = [];
  const skipped: ShoppingListItem[] = [];
  const byProduct = new Map<string, number>();
  for (const item of items) {
    if (item.completed || itemAvailability(item, byId) !== "ok" || !item.productId) {
      skipped.push(item);
      continue;
    }
    const product = byId(item.productId)!;
    const want = clampListQty(item.quantity);
    const quantity = product.stock == null ? want : Math.min(want, product.stock);
    if (quantity < 1) {
      skipped.push(item);
      continue;
    }
    const at = byProduct.get(item.productId);
    if (at === undefined) {
      byProduct.set(item.productId, addable.length);
      addable.push({ productId: item.productId, quantity });
    } else {
      addable[at] = {
        productId: item.productId,
        quantity: Math.max(addable[at]!.quantity, quantity),
      };
    }
  }
  return { addable, skipped };
}

/**
 * Substitutos para um item indisponível, reusando o ranking do carrinho
 * (`suggestSubstitutions`: mesma categoria/marca, só disponíveis).
 * Item manual ou produto que sumiu do catálogo: sem base, sem sugestão.
 */
export function substitutesFor(
  item: Pick<ShoppingListItem, "productId" | "manualName">,
  catalog: Product[],
  opts: { limit?: number | undefined; excludeIds?: Iterable<string> } = {},
): SubstitutionSuggestion[] {
  if (!item.productId) return [];
  const target = catalog.find((p) => p.id === item.productId);
  if (!target) return [];
  return suggestSubstitutions(target, catalog, opts);
}

export type FavoritePriceChange = {
  /** Preço atual − preço ao favoritar (negativo = baixou). */
  difference: number;
  dropped: boolean;
};

/** Variação desde o favorito; null sem preço de referência ou atual. */
export function favoritePriceChange(
  favorite: FavoriteEntry,
  currentPrice: number | null | undefined,
): FavoritePriceChange | null {
  if (favorite.priceAtFavorite == null || currentPrice == null || !(currentPrice > 0)) return null;
  const difference =
    (Math.round(currentPrice * 100) - Math.round(favorite.priceAtFavorite * 100)) / 100;
  return { difference, dropped: difference < 0 };
}

// ------------------------------------------------- serialização (visitante)

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const asString = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const asBool = (v: unknown): boolean => v === true;
const asNumberOrNull = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

function parseFavorite(raw: unknown): FavoriteEntry | null {
  if (!isRecord(raw)) return null;
  const productId = asString(raw["productId"]);
  if (!productId) return null;
  return {
    productId,
    notifyBackInStock: asBool(raw["notifyBackInStock"]),
    notifyPriceDrop: asBool(raw["notifyPriceDrop"]),
    priceAtFavorite: asNumberOrNull(raw["priceAtFavorite"]),
    createdAt: asString(raw["createdAt"]) ?? new Date(0).toISOString(),
  };
}

function parseItem(raw: unknown, listId: string): ShoppingListItem | null {
  if (!isRecord(raw)) return null;
  const normalized = normalizeItemInput({
    productId: asString(raw["productId"]),
    manualName: asString(raw["manualName"]),
    quantity: asNumberOrNull(raw["quantity"]) ?? 1,
    note: asString(raw["note"]),
    completed: asBool(raw["completed"]),
    clientKey: asString(raw["clientKey"]) ?? undefined,
  });
  if (!normalized) return null;
  const clientKey = normalized.clientKey ?? asString(raw["id"]);
  if (!clientKey) return null;
  const createdAt = asString(raw["createdAt"]) ?? new Date(0).toISOString();
  return {
    id: asString(raw["id"]) ?? clientKey,
    listId,
    productId: normalized.productId,
    manualName: normalized.manualName,
    quantity: normalized.quantity,
    note: normalized.note,
    completed: normalized.completed,
    clientKey,
    createdAt,
    updatedAt: asString(raw["updatedAt"]) ?? createdAt,
  };
}

function parseList(raw: unknown): ShoppingList | null {
  if (!isRecord(raw)) return null;
  const clientKey = asString(raw["clientKey"]) ?? asString(raw["id"]);
  const name = normalizeListName(asString(raw["name"]));
  if (!clientKey || !name) return null;
  const id = asString(raw["id"]) ?? clientKey;
  const createdAt = asString(raw["createdAt"]) ?? new Date(0).toISOString();
  const items = Array.isArray(raw["items"])
    ? raw["items"].flatMap((i) => {
        const item = parseItem(i, id);
        return item ? [item] : [];
      })
    : [];
  return {
    id,
    name,
    archivedAt: asString(raw["archivedAt"]),
    // Visitante não tem link de compartilhamento (não há linha no servidor).
    shareEnabled: false,
    clientKey,
    createdAt,
    updatedAt: asString(raw["updatedAt"]) ?? createdAt,
    items,
  };
}

/** Lê o estado do visitante tolerando lixo/versão antiga: inválido sai fora. */
export function parseListsState(raw: string | null | undefined): ListsState {
  if (!raw) return { favorites: [], lists: [] };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return { favorites: [], lists: [] };
    const favorites = Array.isArray(parsed["favorites"])
      ? mergeFavorites(
          parsed["favorites"].flatMap((f) => {
            const fav = parseFavorite(f);
            return fav ? [fav] : [];
          }),
          [],
        )
      : [];
    const lists = Array.isArray(parsed["lists"])
      ? mergeLists(
          [],
          parsed["lists"].flatMap((l) => {
            const list = parseList(l);
            return list ? [list] : [];
          }),
        )
      : [];
    return { favorites, lists };
  } catch {
    return { favorites: [], lists: [] };
  }
}

export const serializeListsState = (state: ListsState): string => JSON.stringify(state);
