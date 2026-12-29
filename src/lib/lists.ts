import { useCallback, useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/lib/auth";
import {
  addInputsToItems,
  clampListQty,
  duplicateListName,
  EMPTY_LISTS_STATE,
  mergeListsState,
  normalizeItemInput,
  normalizeListName,
  parseListsState,
  serializeListsState,
  type FavoriteEntry,
  type ListItemInput,
  type ListsState,
  type NormalizedItemInput,
  type ShoppingList,
  type ShoppingListItem,
} from "@/lib/lists-core";

export type {
  FavoriteEntry,
  ListItemInput,
  ListsState,
  ShoppingList,
  ShoppingListItem,
} from "@/lib/lists-core";

/**
 * Fase 30 — favoritos e listas de compras.
 *
 * Como a despensa (`pantry.ts`): com conta, tudo fica no servidor sob RLS
 * owner-only; como visitante, fica neste aparelho (localStorage) e é levado
 * para a conta ao entrar, com merge idempotente por `clientKey`
 * (favoritos = união; quantidade = maior valor, nunca soma — ver
 * `lists-core.ts`). O estado mora no cache do React Query, então header,
 * página de favoritos e listas enxergam a mesma coisa sem provider novo.
 *
 * Alertas (`setAlert`) gravam só o consentimento; nenhum envio acontece.
 * Compartilhar exige conta: o token é gerado aqui, só o hash sha256 vai
 * para o banco e o token em claro é devolvido uma única vez por
 * `enableShare`. A leitura do link é a RPC `get_shared_list` (sem PII),
 * chamada direto pelo cliente — não precisa de server function.
 *
 * Erros de validação lançam `Error` (pt-BR) sem toast; falha ao salvar
 * mostra toast, recarrega o estado do servidor e também lança, para a UI
 * poder aguardar (`await`) e tratar.
 */
const LOCAL_KEY = "mercado-matos-favorites-lists";

function readLocal(): ListsState {
  try {
    return parseListsState(localStorage.getItem(LOCAL_KEY));
  } catch {
    return { favorites: [], lists: [] };
  }
}
function writeLocal(state: ListsState) {
  try {
    localStorage.setItem(LOCAL_KEY, serializeListsState(state));
  } catch {
    /* sem espaço: ignora, igual à despensa */
  }
}
function clearLocal() {
  try {
    localStorage.removeItem(LOCAL_KEY);
  } catch {
    /* ignora */
  }
}

const nowIso = () => new Date().toISOString();

function newClientKey(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  const bytes = new Uint8Array(16);
  c?.getRandomValues(bytes);
  if (!c) for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(value: string): Promise<string> {
  if (typeof crypto === "undefined" || !crypto.subtle)
    throw new Error("Compartilhamento indisponível neste navegador (contexto inseguro).");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Token de compartilhamento: 32 bytes aleatórios em base64url (~43 chars). */
function newShareToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// ------------------------------------------------------------ linhas do DB
// share_token_hash nunca é selecionado: o cliente só sabe se o link está ligado.

type FavoriteRow = {
  product_id: string;
  notify_back_in_stock: boolean;
  notify_price_drop: boolean;
  price_at_favorite: number | null;
  created_at: string;
};
type ListRow = {
  id: string;
  name: string;
  archived_at: string | null;
  share_enabled: boolean;
  client_key: string;
  created_at: string;
  updated_at: string;
};
type ItemRow = {
  id: string;
  list_id: string;
  product_id: string | null;
  manual_name: string | null;
  quantity: number;
  note: string | null;
  completed: boolean;
  client_key: string;
  created_at: string;
  updated_at: string;
};

const favoriteFromRow = (r: FavoriteRow): FavoriteEntry => ({
  productId: r.product_id,
  notifyBackInStock: r.notify_back_in_stock,
  notifyPriceDrop: r.notify_price_drop,
  priceAtFavorite: r.price_at_favorite == null ? null : Number(r.price_at_favorite),
  createdAt: r.created_at,
});

const itemFromRow = (r: ItemRow): ShoppingListItem => ({
  id: r.id,
  listId: r.list_id,
  productId: r.product_id,
  manualName: r.manual_name,
  quantity: clampListQty(r.quantity),
  note: r.note,
  completed: r.completed,
  clientKey: r.client_key,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const itemToRow = (listId: string, item: ShoppingListItem) => ({
  list_id: listId,
  product_id: item.productId,
  manual_name: item.manualName,
  quantity: clampListQty(item.quantity),
  note: item.note,
  completed: item.completed,
  client_key: item.clientKey,
});

async function fetchRemote(userId: string): Promise<ListsState> {
  const [favoritesRes, listsRes] = await Promise.all([
    supabase
      .from("favorite_products")
      .select("product_id, notify_back_in_stock, notify_price_drop, price_at_favorite, created_at")
      .eq("user_id", userId)
      .order("created_at"),
    supabase
      .from("shopping_lists")
      .select("id, name, archived_at, share_enabled, client_key, created_at, updated_at")
      .eq("user_id", userId)
      .order("created_at"),
  ]);
  if (favoritesRes.error) throw favoritesRes.error;
  if (listsRes.error) throw listsRes.error;
  const listRows = (listsRes.data ?? []) as ListRow[];
  let itemRows: ItemRow[] = [];
  if (listRows.length) {
    const itemsRes = await supabase
      .from("shopping_list_items")
      .select(
        "id, list_id, product_id, manual_name, quantity, note, completed, client_key, created_at, updated_at",
      )
      .in(
        "list_id",
        listRows.map((l) => l.id),
      )
      .order("created_at");
    if (itemsRes.error) throw itemsRes.error;
    itemRows = (itemsRes.data ?? []) as ItemRow[];
  }
  const itemsByList = new Map<string, ShoppingListItem[]>();
  for (const row of itemRows) {
    const items = itemsByList.get(row.list_id) ?? [];
    items.push(itemFromRow(row));
    itemsByList.set(row.list_id, items);
  }
  return {
    favorites: ((favoritesRes.data ?? []) as FavoriteRow[]).map(favoriteFromRow),
    lists: listRows.map((r) => ({
      id: r.id,
      name: r.name,
      archivedAt: r.archived_at,
      shareEnabled: r.share_enabled,
      clientKey: r.client_key,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      items: itemsByList.get(r.id) ?? [],
    })),
  };
}

/**
 * Grava o estado já mesclado. Tudo por upsert nas chaves de idempotência
 * (favorito: user+produto; lista: user+client_key; item: lista+client_key),
 * então repetir depois de uma falha no meio não duplica nem soma nada.
 * Campos de compartilhamento não são enviados: merge nunca liga/desliga link.
 */
async function pushMerged(userId: string, merged: ListsState): Promise<void> {
  if (merged.favorites.length) {
    const { error } = await supabase.from("favorite_products").upsert(
      merged.favorites.map((f) => ({
        user_id: userId,
        product_id: f.productId,
        notify_back_in_stock: f.notifyBackInStock,
        notify_price_drop: f.notifyPriceDrop,
        price_at_favorite: f.priceAtFavorite,
        created_at: f.createdAt,
      })),
      { onConflict: "user_id,product_id" },
    );
    if (error) throw error;
  }
  for (const list of merged.lists) {
    const { data, error } = await supabase
      .from("shopping_lists")
      .upsert(
        {
          user_id: userId,
          name: list.name,
          archived_at: list.archivedAt,
          client_key: list.clientKey,
        },
        { onConflict: "user_id,client_key" },
      )
      .select("id")
      .single();
    if (error) throw error;
    if (list.items.length) {
      const { error: itemsError } = await supabase.from("shopping_list_items").upsert(
        list.items.map((item) => itemToRow(data.id, item)),
        { onConflict: "list_id,client_key" },
      );
      if (itemsError) throw itemsError;
    }
  }
}

async function loadState(userId: string | undefined): Promise<ListsState> {
  const local = readLocal();
  if (!userId) return local;
  if (local.favorites.length || local.lists.length) {
    const remote = await fetchRemote(userId);
    await pushMerged(userId, mergeListsState(remote, local));
    // Só limpa o aparelho depois do merge gravado; se falhar, o próximo
    // carregamento repete o mesmo merge idempotente.
    clearLocal();
  }
  return fetchRemote(userId);
}

// ------------------------------------------------------- lista compartilhada

export type SharedListItem = {
  productId: string | null;
  manualName: string | null;
  quantity: number;
  note: string | null;
  completed: boolean;
};
export type SharedList = { name: string; items: SharedListItem[] };

/**
 * Lê uma lista pelo token do link (RPC `get_shared_list`, sem PII).
 * `null` = token inválido, link revogado ou lista arquivada.
 * Falha de rede/servidor lança, para a UI não confundir com link inválido.
 */
export async function getSharedList(token: string): Promise<SharedList | null> {
  const trimmed = token.trim();
  if (!trimmed) return null;
  const { data, error } = await supabase.rpc("get_shared_list", { _token: trimmed });
  if (error) throw error;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  if (typeof record["name"] !== "string") return null;
  const rawItems = Array.isArray(record["items"]) ? record["items"] : [];
  const items: SharedListItem[] = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const i = raw as Record<string, unknown>;
    const productId = typeof i["product_id"] === "string" ? i["product_id"] : null;
    const manualName = typeof i["manual_name"] === "string" ? i["manual_name"] : null;
    if (!productId && !manualName) continue;
    items.push({
      productId,
      manualName: productId ? null : manualName,
      quantity: clampListQty(typeof i["quantity"] === "number" ? i["quantity"] : 1),
      note: typeof i["note"] === "string" ? i["note"] : null,
      completed: i["completed"] === true,
    });
  }
  return { name: record["name"], items };
}

// ------------------------------------------------------------------- hook

export type AlertPatch = {
  notifyBackInStock?: boolean | undefined;
  notifyPriceDrop?: boolean | undefined;
};

export type ItemPatch = {
  quantity?: number | undefined;
  note?: string | null | undefined;
  completed?: boolean | undefined;
  /** Trocar o conteúdo do item (produto XOR manual continua valendo). */
  productId?: string | null | undefined;
  manualName?: string | null | undefined;
};

type IdMap = Map<string, string>;

const remapIds = (state: ListsState, map: IdMap): ListsState => ({
  favorites: state.favorites,
  lists: state.lists.map((list) => {
    const id = map.get(list.id) ?? list.id;
    return {
      ...list,
      id,
      items: list.items.map((item) => ({
        ...item,
        id: map.get(item.id) ?? item.id,
        listId: id,
      })),
    };
  }),
});

export function useFavoritesLists() {
  const { user, loading: authLoading } = useAuth();
  const qc = useQueryClient();
  const userId = user?.id;
  const key = useMemo(() => ["favorites-lists", userId ?? "guest"] as const, [userId]);
  const q = useQuery({
    queryKey: key,
    queryFn: () => loadState(userId),
    enabled: !authLoading,
  });
  const state = q.data ?? EMPTY_LISTS_STATE;

  const current = useCallback(
    (): ListsState => qc.getQueryData<ListsState>(key) ?? EMPTY_LISTS_STATE,
    [qc, key],
  );

  /**
   * Aplica `next` na hora (otimista) e persiste. Visitante grava no
   * aparelho; com conta, `persist` grava no servidor e pode devolver o
   * mapa de ids temporários -> ids reais das linhas criadas.
   */
  const commit = useCallback(
    async (next: ListsState, persist?: (userId: string) => Promise<IdMap | void>) => {
      qc.setQueryData(key, next);
      if (!userId) {
        writeLocal(next);
        return;
      }
      try {
        const idMap = persist ? await persist(userId) : undefined;
        if (idMap && idMap.size) qc.setQueryData(key, remapIds(current(), idMap));
      } catch (error) {
        toast.error("Não foi possível salvar. Tente novamente.");
        await qc.invalidateQueries({ queryKey: key });
        throw error;
      }
    },
    [qc, key, userId, current],
  );

  const requireList = (listId: string): ShoppingList => {
    const list = current().lists.find((l) => l.id === listId);
    if (!list) throw new Error("Lista não encontrada.");
    return list;
  };

  const replaceList = (list: ShoppingList): ListsState => {
    const cur = current();
    return { ...cur, lists: cur.lists.map((l) => (l.id === list.id ? list : l)) };
  };

  // ------------------------------------------------------------- favoritos

  const isFavorite = useCallback(
    (productId: string) => state.favorites.some((f) => f.productId === productId),
    [state.favorites],
  );
  const favoriteIds = useMemo(
    () => new Set(state.favorites.map((f) => f.productId)),
    [state.favorites],
  );

  /**
   * Favorita/desfavorita. Aceita o id ou o produto; `price` (ou
   * `product.price`) fica registrado como preço ao favoritar.
   * Devolve o novo estado: true = favoritado.
   */
  const toggleFavorite = useCallback(
    async (
      product: string | { id: string; price?: number | undefined },
      price?: number | undefined,
    ): Promise<boolean> => {
      const productId = typeof product === "string" ? product : product.id;
      if (!productId) throw new Error("Produto inválido.");
      const cur = current();
      const existing = cur.favorites.find((f) => f.productId === productId);
      if (existing) {
        await commit(
          { ...cur, favorites: cur.favorites.filter((f) => f.productId !== productId) },
          async (uid) => {
            const { error } = await supabase
              .from("favorite_products")
              .delete()
              .eq("user_id", uid)
              .eq("product_id", productId);
            if (error) throw error;
          },
        );
        return false;
      }
      const priceAtFavorite =
        price ?? (typeof product === "string" ? undefined : product.price) ?? null;
      const entry: FavoriteEntry = {
        productId,
        notifyBackInStock: false,
        notifyPriceDrop: false,
        priceAtFavorite:
          priceAtFavorite != null && Number.isFinite(priceAtFavorite) && priceAtFavorite >= 0
            ? Math.round(priceAtFavorite * 100) / 100
            : null,
        createdAt: nowIso(),
      };
      await commit({ ...cur, favorites: [...cur.favorites, entry] }, async (uid) => {
        // Upsert só com estes campos: se já existia em outro aparelho, o
        // consentimento de alerta gravado lá não é apagado.
        const { error } = await supabase.from("favorite_products").upsert(
          {
            user_id: uid,
            product_id: productId,
            price_at_favorite: entry.priceAtFavorite,
          },
          { onConflict: "user_id,product_id" },
        );
        if (error) throw error;
      });
      return true;
    },
    [commit, current],
  );

  /**
   * Liga/desliga o consentimento de alertas de um favorito. Se o produto
   * ainda não é favorito, ele passa a ser (para o consentimento não se
   * perder). Nenhuma notificação é enviada por esta fase.
   */
  const setAlert = useCallback(
    async (productId: string, patch: AlertPatch): Promise<FavoriteEntry> => {
      if (!productId) throw new Error("Produto inválido.");
      const cur = current();
      const existing = cur.favorites.find((f) => f.productId === productId);
      const entry: FavoriteEntry = {
        productId,
        notifyBackInStock: patch.notifyBackInStock ?? existing?.notifyBackInStock ?? false,
        notifyPriceDrop: patch.notifyPriceDrop ?? existing?.notifyPriceDrop ?? false,
        priceAtFavorite: existing?.priceAtFavorite ?? null,
        createdAt: existing?.createdAt ?? nowIso(),
      };
      await commit(
        {
          ...cur,
          favorites: existing
            ? cur.favorites.map((f) => (f.productId === productId ? entry : f))
            : [...cur.favorites, entry],
        },
        async (uid) => {
          const { error } = await supabase.from("favorite_products").upsert(
            {
              user_id: uid,
              product_id: productId,
              notify_back_in_stock: entry.notifyBackInStock,
              notify_price_drop: entry.notifyPriceDrop,
              price_at_favorite: entry.priceAtFavorite,
              created_at: entry.createdAt,
            },
            { onConflict: "user_id,product_id" },
          );
          if (error) throw error;
        },
      );
      return entry;
    },
    [commit, current],
  );

  // ---------------------------------------------------------------- listas

  const makeItem = (listId: string, input: NormalizedItemInput): ShoppingListItem => {
    const clientKey = input.clientKey ?? newClientKey();
    const at = nowIso();
    return {
      id: clientKey,
      listId,
      productId: input.productId,
      manualName: input.manualName,
      quantity: input.quantity,
      note: input.note,
      completed: input.completed,
      clientKey,
      createdAt: at,
      updatedAt: at,
    };
  };

  const normalizeInputs = (inputs: ListItemInput[]): NormalizedItemInput[] => {
    const normalized = inputs.map(normalizeItemInput);
    if (normalized.some((i) => i === null))
      throw new Error("Item inválido: informe um produto ou um nome manual.");
    return normalized as NormalizedItemInput[];
  };

  /** Insere lista+itens no servidor e devolve o mapa de ids temporários. */
  const insertListRemote = async (uid: string, list: ShoppingList): Promise<IdMap> => {
    const { data, error } = await supabase
      .from("shopping_lists")
      .insert({ user_id: uid, name: list.name, client_key: list.clientKey })
      .select("id")
      .single();
    if (error) throw error;
    const idMap: IdMap = new Map([[list.id, data.id]]);
    if (list.items.length) {
      const { data: rows, error: itemsError } = await supabase
        .from("shopping_list_items")
        .insert(list.items.map((item) => itemToRow(data.id, item)))
        .select("id, client_key");
      if (itemsError) {
        // Não deixa lista vazia órfã se os itens falharem.
        await supabase.from("shopping_lists").delete().eq("id", data.id).eq("user_id", uid);
        throw itemsError;
      }
      const byClientKey = new Map(list.items.map((i) => [i.clientKey, i.id]));
      for (const row of rows ?? []) {
        const tempId = byClientKey.get(row.client_key);
        if (tempId) idMap.set(tempId, row.id);
      }
    }
    return idMap;
  };

  /** Cria lista (opcionalmente já com itens) e devolve a lista criada. */
  const createList = useCallback(
    async (name: string, items: ListItemInput[] = []): Promise<ShoppingList> => {
      const validName = normalizeListName(name);
      if (!validName) throw new Error("Dê um nome para a lista.");
      const clientKey = newClientKey();
      const at = nowIso();
      const list: ShoppingList = {
        id: clientKey,
        name: validName,
        archivedAt: null,
        shareEnabled: false,
        clientKey,
        createdAt: at,
        updatedAt: at,
        items: [],
      };
      list.items = addInputsToItems([], normalizeInputs(items), (input) =>
        makeItem(list.id, input),
      );
      const cur = current();
      await commit({ ...cur, lists: [...cur.lists, list] }, (uid) => insertListRemote(uid, list));
      // Depois do commit os ids temporários já foram trocados pelos reais.
      return current().lists.find((l) => l.clientKey === clientKey) ?? list;
    },
    // makeItem/insertListRemote são estáveis o bastante (sem estado do hook).

    [commit, current],
  );

  /** Atalho semântico: lista nova a partir de receita/pedido/despensa. */
  const createListFrom = useCallback(
    (name: string, items: ListItemInput[]) => createList(name, items),
    [createList],
  );

  const renameList = useCallback(
    async (listId: string, name: string): Promise<void> => {
      const validName = normalizeListName(name);
      if (!validName) throw new Error("Dê um nome para a lista.");
      const list = requireList(listId);
      await commit(replaceList({ ...list, name: validName, updatedAt: nowIso() }), async (uid) => {
        const { error } = await supabase
          .from("shopping_lists")
          .update({ name: validName })
          .eq("id", listId)
          .eq("user_id", uid);
        if (error) throw error;
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [commit, current],
  );

  /** Arquiva (true) ou desarquiva (false). Arquivada sai do link público. */
  const archiveList = useCallback(
    async (listId: string, archived = true): Promise<void> => {
      const list = requireList(listId);
      const archivedAt = archived ? nowIso() : null;
      await commit(replaceList({ ...list, archivedAt, updatedAt: nowIso() }), async (uid) => {
        const { error } = await supabase
          .from("shopping_lists")
          .update({ archived_at: archivedAt })
          .eq("id", listId)
          .eq("user_id", uid);
        if (error) throw error;
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [commit, current],
  );

  const deleteList = useCallback(
    async (listId: string): Promise<void> => {
      requireList(listId);
      const cur = current();
      await commit({ ...cur, lists: cur.lists.filter((l) => l.id !== listId) }, async (uid) => {
        const { error } = await supabase
          .from("shopping_lists")
          .delete()
          .eq("id", listId)
          .eq("user_id", uid);
        if (error) throw error;
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [commit, current],
  );

  /** Duplica sem copiar o compartilhamento: a cópia nasce privada e ativa. */
  const duplicateList = useCallback(
    async (listId: string, name?: string): Promise<ShoppingList> => {
      const source = requireList(listId);
      const validName =
        name === undefined ? duplicateListName(source.name) : normalizeListName(name);
      if (!validName) throw new Error("Dê um nome para a lista.");
      const clientKey = newClientKey();
      const at = nowIso();
      const copy: ShoppingList = {
        id: clientKey,
        name: validName,
        archivedAt: null,
        shareEnabled: false,
        clientKey,
        createdAt: at,
        updatedAt: at,
        items: source.items.map((item) => {
          const itemKey = newClientKey();
          return {
            ...item,
            id: itemKey,
            listId: clientKey,
            clientKey: itemKey,
            createdAt: at,
            updatedAt: at,
          };
        }),
      };
      const cur = current();
      await commit({ ...cur, lists: [...cur.lists, copy] }, (uid) => insertListRemote(uid, copy));
      return current().lists.find((l) => l.clientKey === clientKey) ?? copy;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [commit, current],
  );

  // ----------------------------------------------------------------- itens

  /**
   * Adiciona itens sem duplicar: mesmo produto/nome manual mantém a maior
   * quantidade (não soma), igual ao merge visitante -> conta.
   */
  const addItemsToList = useCallback(
    async (listId: string, inputs: ListItemInput[]): Promise<ShoppingList> => {
      const list = requireList(listId);
      const normalized = normalizeInputs(inputs);
      if (!normalized.length) return list;
      const items = addInputsToItems(list.items, normalized, (input) => makeItem(listId, input));
      const next = { ...list, items, updatedAt: nowIso() };
      await commit(replaceList(next), async (uid) => {
        void uid; // RLS garante que a lista é do usuário
        const { data, error } = await supabase
          .from("shopping_list_items")
          .upsert(
            items.map((item) => itemToRow(listId, item)),
            { onConflict: "list_id,client_key" },
          )
          .select("id, client_key");
        if (error) throw error;
        const byClientKey = new Map(items.map((i) => [i.clientKey, i.id]));
        const idMap: IdMap = new Map();
        for (const row of data ?? []) {
          const tempId = byClientKey.get(row.client_key);
          if (tempId && tempId !== row.id) idMap.set(tempId, row.id);
        }
        return idMap;
      });
      return current().lists.find((l) => l.id === listId) ?? next;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [commit, current],
  );

  const addItem = useCallback(
    (listId: string, input: ListItemInput) => addItemsToList(listId, [input]),
    [addItemsToList],
  );

  const updateItem = useCallback(
    async (listId: string, itemId: string, patch: ItemPatch): Promise<void> => {
      const list = requireList(listId);
      const item = list.items.find((i) => i.id === itemId);
      if (!item) throw new Error("Item não encontrado.");
      const normalized = normalizeItemInput({
        productId: patch.productId === undefined ? item.productId : patch.productId,
        manualName: patch.manualName === undefined ? item.manualName : patch.manualName,
        quantity: patch.quantity ?? item.quantity,
        note: patch.note === undefined ? item.note : patch.note,
        completed: patch.completed ?? item.completed,
        clientKey: item.clientKey,
      });
      if (!normalized) throw new Error("Item inválido: informe um produto ou um nome manual.");
      const nextItem: ShoppingListItem = {
        ...item,
        productId: normalized.productId,
        manualName: normalized.manualName,
        quantity: normalized.quantity,
        note: normalized.note,
        completed: normalized.completed,
        updatedAt: nowIso(),
      };
      const next = {
        ...list,
        items: list.items.map((i) => (i.id === itemId ? nextItem : i)),
        updatedAt: nowIso(),
      };
      await commit(replaceList(next), async () => {
        const { error } = await supabase
          .from("shopping_list_items")
          .update({
            product_id: nextItem.productId,
            manual_name: nextItem.manualName,
            quantity: nextItem.quantity,
            note: nextItem.note,
            completed: nextItem.completed,
          })
          .eq("id", itemId)
          .eq("list_id", listId);
        if (error) throw error;
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [commit, current],
  );

  const setItemCompleted = useCallback(
    (listId: string, itemId: string, completed: boolean) =>
      updateItem(listId, itemId, { completed }),
    [updateItem],
  );

  const removeItem = useCallback(
    async (listId: string, itemId: string): Promise<void> => {
      const list = requireList(listId);
      if (!list.items.some((i) => i.id === itemId)) throw new Error("Item não encontrado.");
      const next = {
        ...list,
        items: list.items.filter((i) => i.id !== itemId),
        updatedAt: nowIso(),
      };
      await commit(replaceList(next), async () => {
        const { error } = await supabase
          .from("shopping_list_items")
          .delete()
          .eq("id", itemId)
          .eq("list_id", listId);
        if (error) throw error;
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [commit, current],
  );

  // --------------------------------------------------------- compartilhamento

  /**
   * Liga (ou rotaciona) o link da lista e devolve o token UMA vez — só o
   * hash sha256 fica no banco, não há como recuperar o token depois.
   * Chamar de novo invalida o link anterior. Exige conta.
   */
  const enableShare = useCallback(
    async (listId: string): Promise<string> => {
      if (!userId) throw new Error("Entre na sua conta para compartilhar a lista.");
      const list = requireList(listId);
      const token = newShareToken();
      const hash = await sha256Hex(token);
      const { data, error } = await supabase
        .from("shopping_lists")
        .update({ share_token_hash: hash, share_enabled: true })
        .eq("id", listId)
        .eq("user_id", userId)
        .select("id")
        .single();
      if (error || !data) {
        toast.error("Não foi possível gerar o link. Tente novamente.");
        throw error ?? new Error("Lista não encontrada.");
      }
      qc.setQueryData(key, replaceList({ ...list, shareEnabled: true, updatedAt: nowIso() }));
      return token;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [qc, key, userId, current],
  );

  /** Revoga o link: limpa hash e desliga. O token antigo para de funcionar. */
  const revokeShare = useCallback(
    async (listId: string): Promise<void> => {
      if (!userId) throw new Error("Entre na sua conta para compartilhar a lista.");
      const list = requireList(listId);
      await commit(
        replaceList({ ...list, shareEnabled: false, updatedAt: nowIso() }),
        async (uid) => {
          const { error } = await supabase
            .from("shopping_lists")
            .update({ share_token_hash: null, share_enabled: false })
            .eq("id", listId)
            .eq("user_id", uid);
          if (error) throw error;
        },
      );
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [commit, current, userId],
  );

  const refresh = useCallback(() => qc.invalidateQueries({ queryKey: key }), [qc, key]);

  return {
    favorites: state.favorites,
    favoriteIds,
    isFavorite,
    lists: state.lists,
    activeLists: state.lists.filter((l) => !l.archivedAt),
    archivedLists: state.lists.filter((l) => l.archivedAt),
    loading: authLoading || q.isLoading,
    signedIn: !!userId,
    error: q.error,
    refresh,
    toggleFavorite,
    setAlert,
    /** Alias de `setAlert` (nome usado pela UI de favoritos). */
    setFavoriteAlert: setAlert,
    createList,
    createListFrom,
    renameList,
    archiveList,
    deleteList,
    duplicateList,
    addItem,
    /** Alias de `addItem` (nome usado pela UI de listas). */
    addListItem: addItem,
    addItemsToList,
    updateItem,
    /** Alias de `updateItem`. */
    updateListItem: updateItem,
    setItemCompleted,
    removeItem,
    /** Alias de `removeItem`. */
    removeListItem: removeItem,
    enableShare,
    revokeShare,
    getSharedList,
  };
}
