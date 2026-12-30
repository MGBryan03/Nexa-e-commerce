import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type React from "react";
import { toast } from "sonner";
import { isAvailable, type Product } from "@/data/products";
import { ensureProductsByIds, isKnownMissing, registerProducts, useCatalog } from "@/lib/catalog";
import { useAuth } from "@/lib/auth";
import {
  MAX_QTY,
  STORAGE_KEY,
  UNDO_REMOVE_WINDOW_MS,
  canContinueSavedCart,
  cartLineKey,
  effectiveUnitPrice,
  isUndoRemoveAvailable,
  mergeCarts,
  moveSavedLineToCart,
  parseSavedCart,
  parseSavedForLater,
  pendingCartLines,
  removeSavedLine,
  saveLineForLater,
  savedForLaterStorageKey,
  serializeSavedForLater,
  reconcile,
  removeCartLines,
  removeOrderedCartLines,
  restoreRemovedCart,
  serializeCart,
  suggestSubstitutions,
  type CartItem,
  type CartLine,
  type CartNotice,
  type LastRemovedCart,
  type SavedForLaterLine,
  type SubstitutionSuggestion,
} from "@/lib/cart-core";
import { fetchAccountCartDetailed, pushAccountCart, type CartSyncMode } from "@/lib/cart-sync";
import {
  defaultVariant,
  findVariant,
  formatGrams,
  getSaleMode,
  getWeightConfig,
  isVariantAvailable,
  maxWeightQty,
  minWeightQty,
  type SaleMode,
} from "@/lib/product-sale";

export type {
  CartItem,
  CartNotice,
  LastRemovedCart,
  SubstitutionSuggestion,
} from "@/lib/cart-core";
export type { CartSyncMode } from "@/lib/cart-sync";
export type { CartLine, SavedForLaterLine } from "@/lib/cart-core";

/** Linha salva para depois já confrontada com o catálogo atual. */
export type SavedForLaterEntry = {
  line: SavedForLaterLine;
  /** Null enquanto o produto não foi confirmado (pendente) ou saiu do catálogo. */
  item: CartItem | null;
  pending: boolean;
  unavailable: boolean;
};

/**
 * idle = só neste aparelho; synced = salvo na conta; pending = aguardando
 * conexão; partial = parte salva na conta e parte só neste aparelho
 * (variação/peso enquanto o backend não tem as colunas — Fase 23).
 */
export type SyncState = "idle" | "syncing" | "synced" | "pending" | "partial";

type CartCtx = {
  /** Itens disponíveis (entram no subtotal e no pedido). */
  items: CartItem[];
  /** Itens esgotados que continuam no carrinho até o cliente remover. */
  unavailable: CartItem[];
  notices: CartNotice[];
  removedCount: number;
  dismissRemoved: () => void;
  acknowledgePrices: () => void;
  /**
   * qty = unidades, ou incrementos de peso no modo "weight" (padrão: 1).
   * Retorna a quantidade EFETIVAMENTE adicionada (0 = esgotado/no teto) —
   * recompra/lote conta só o que entrou. `silent` suprime os toasts por
   * item para quem mostra um resumo agregado.
   */
  add: (
    p: Product,
    opts?: { variantId?: string; saleMode?: SaleMode; qty?: number; silent?: boolean },
  ) => number;
  remove: (id: string, variantId?: string, saleMode?: SaleMode) => void;
  setQty: (id: string, qty: number, variantId?: string, saleMode?: SaleMode) => void;
  clear: () => void;
  /**
   * Pós-pedido: remove só as linhas pedidas (chaves `cartLineKey`),
   * mantendo indisponíveis que a UI prometeu guardar. Limpa o cupom usado.
   */
  clearOrdered: (orderedKeys: Iterable<string>) => void;
  count: number;
  subtotal: number;
  /** Economia do oldPrice real já embutida no subtotal (Fase 23). */
  savings: number;
  subtotalBeforeSavings: number;
  /**
   * Fase 23: última remoção desfazível (null fora da janela). A UI mostra o
   * toast com "Desfazer" chamando `undoRemove` — o estado mora aqui.
   */
  lastRemoved: LastRemovedCart | null;
  undoRemove: () => boolean;
  dismissLastRemoved: () => void;
  /** Sugestões de substituição do catálogo atual (exclui o que já está no carrinho). */
  getSubstitutionSuggestions: (
    target: Product,
    opts?: { variantId?: string; limit?: number },
  ) => SubstitutionSuggestion[];
  /** ISO da última gravação local do carrinho (null se nunca salvou). */
  savedAt: string | null;
  /** Grava agora com carimbo de tempo ("salvar para continuar depois"). */
  saveCart: () => string | null;
  /**
   * Retoma o carrinho salvo neste aparelho, mesclando com o atual sem
   * perder nada (maior quantidade por linha). False se não há salvo.
   */
  continueSavedCart: () => boolean;
  syncState: SyncState;
  /** Esquema usado no último sync com a conta (null = ainda não sincronizou). */
  syncMode: CartSyncMode | null;
  /** Linhas só neste aparelho no modo legado (variação/peso). */
  unsyncedCount: number;
  /** Fase 22: só o código do cupom (nunca desconto confiado do cliente). */
  couponCode: string | null;
  setCouponCode: (code: string | null) => void;
  /** Linhas aguardando confirmação do catálogo: visíveis, fora do subtotal. */
  pendingItems: CartLine[];
  /** Itens salvos para depois (fora do carrinho/subtotal/pedido). */
  savedForLater: SavedForLaterEntry[];
  saveForLater: (id: string, variantId?: string, saleMode?: SaleMode) => void;
  moveSavedToCart: (id: string, variantId?: string, saleMode?: SaleMode) => void;
  removeSavedForLater: (id: string, variantId?: string, saleMode?: SaleMode) => void;
  drawerOpen: boolean;
  setDrawerOpen: (v: boolean) => void;
};

// Mesmo contexto entre recargas a quente do editor (evita "fora do CartProvider" após editar este arquivo).
const g = globalThis as { __mmCartCtx?: React.Context<CartCtx | null> };
const Ctx = (g.__mmCartCtx ??= createContext<CartCtx | null>(null));

export function CartProvider({ children }: { children: ReactNode }) {
  const [lines, setLines] = useState<CartLine[]>([]);
  const [hydrated, setHydrated] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [removedCount, setRemovedCount] = useState(0);
  const [couponCode, setCouponCodeState] = useState<string | null>(null);
  const [syncState, setSyncState] = useState<SyncState>("idle");
  const [syncMode, setSyncMode] = useState<CartSyncMode | null>(null);
  const [unsyncedCount, setUnsyncedCount] = useState(0);
  const [lastRemoved, setLastRemoved] = useState<LastRemovedCart | null>(null);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [savedLines, setSavedLines] = useState<SavedForLaterLine[]>([]);
  // Dono atual da lista "salvar para depois" neste aparelho (null = visitante).
  const savedOwnerRef = useRef<string | null | undefined>(undefined);
  const [retry, setRetry] = useState(0);
  const { byId, products, ready } = useCatalog();
  const { user, loading: authLoading } = useAuth();
  const userId = user?.id ?? null;

  const linesRef = useRef<CartLine[]>([]);
  linesRef.current = lines;
  // Linhas como vieram do aparelho: a 1ª gravação não pode carimbar "agora"
  // por cima do savedAt antigo, senão "continuar de onde parou" perde a idade.
  const restoredLinesJson = useRef<string | null>(null);

  // 1) Recupera o carrinho local (JSON inválido/antigo é tratado em parseSavedCart).
  useEffect(() => {
    try {
      const snapshot = parseSavedCart(localStorage.getItem(STORAGE_KEY));
      restoredLinesJson.current = JSON.stringify(snapshot.lines);
      setLines(snapshot.lines);
      setSavedAt(snapshot.savedAt);
      savedOwnerRef.current = null;
      setSavedLines(parseSavedForLater(localStorage.getItem(savedForLaterStorageKey(null))));
      const savedCoupon = localStorage.getItem("nexxa-coupon-code");
      if (savedCoupon) setCouponCodeState(savedCoupon.slice(0, 40));
    } catch {
      /* armazenamento indisponível */
    }
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    if (restoredLinesJson.current === JSON.stringify(lines)) return;
    restoredLinesJson.current = null;
    const iso = new Date().toISOString();
    try {
      localStorage.setItem(STORAGE_KEY, serializeCart(lines, iso));
      setSavedAt(iso);
    } catch {
      /* ignore */
    }
  }, [lines, hydrated]);

  useEffect(() => {
    if (!hydrated || savedOwnerRef.current === undefined) return;
    try {
      localStorage.setItem(
        savedForLaterStorageKey(savedOwnerRef.current),
        serializeSavedForLater(savedLines),
      );
    } catch {
      /* ignore */
    }
  }, [savedLines, hydrated]);

  // A janela do "desfazer" expira sozinha (o toast da UI acompanha lastRemoved).
  useEffect(() => {
    if (!lastRemoved) return;
    const ms = Math.max(0, Date.parse(lastRemoved.expiresAt) - Date.now());
    const t = window.setTimeout(() => setLastRemoved(null), Math.min(ms, UNDO_REMOVE_WINDOW_MS));
    return () => window.clearTimeout(t);
  }, [lastRemoved]);

  const view = useMemo(() => reconcile(lines, byId), [lines, byId]);

  // 2) Fase 37: hidrata os itens por IDs (root só traz destaques) e só
  // retira linha confirmada ausente no servidor — nunca por não estar
  // nos destaques nem por falha de rede.
  useEffect(() => {
    const ids = [...lines, ...savedLines].map((l) => l.id);
    if (ids.length) void ensureProductsByIds(ids);
  }, [lines, savedLines]);
  useEffect(() => {
    if (!ready) return;
    const gone = lines.filter((l) => isKnownMissing(l.id));
    if (!gone.length) return;
    setRemovedCount((n) => n + gone.length);
    setLines((cur) => cur.filter((l) => !isKnownMissing(l.id)));
  }, [ready, lines, view.kept]);

  // 3) Sincronização com a conta.
  const syncedFor = useRef<string | null>(null);
  // Linhas que estão de fato na conta (no legado, só as simples): é contra
  // elas que calculamos o que foi removido, sem apagar variação alheia.
  const remoteLines = useRef<CartLine[]>([]);
  // Última conta vista neste aparelho e a transição em andamento: é o que
  // distingue visitante→conta (mescla) de troca A→B (nunca mescla).
  const lastAccountRef = useRef<string | null | undefined>(undefined);
  const pendingMergeRef = useRef<{ userId: string; mergeGuest: boolean } | null>(null);

  useEffect(() => {
    if (!hydrated || authLoading) return;
    if (!userId) {
      if (typeof lastAccountRef.current === "string") {
        // Saiu da conta: carrinho/cupom/salvos da conta não ficam expostos
        // neste aparelho; volta a lista do visitante.
        syncedFor.current = null;
        remoteLines.current = [];
        pendingMergeRef.current = null;
        setSyncMode(null);
        setUnsyncedCount(0);
        setLastRemoved(null);
        linesRef.current = [];
        setLines([]);
        setCouponCodeState(null);
        savedOwnerRef.current = null;
        try {
          localStorage.removeItem("nexxa-coupon-code");
          setSavedLines(parseSavedForLater(localStorage.getItem(savedForLaterStorageKey(null))));
        } catch {
          setSavedLines([]);
        }
      }
      lastAccountRef.current = null;
      setSyncState("idle");
      return;
    }
    if (syncedFor.current === userId) return;
    if (!pendingMergeRef.current || pendingMergeRef.current.userId !== userId) {
      const prev = lastAccountRef.current;
      const switched = typeof prev === "string" && prev !== userId;
      pendingMergeRef.current = { userId, mergeGuest: !switched };
      if (switched) {
        // Troca direta A→B: descarta o estado privado de A ANTES de buscar
        // B e carrega só o carrinho/salvos de B — sem mesclar nada de A.
        syncedFor.current = null;
        remoteLines.current = [];
        setSyncMode(null);
        setUnsyncedCount(0);
        setLastRemoved(null);
        linesRef.current = [];
        setLines([]);
        setCouponCodeState(null);
        savedOwnerRef.current = userId;
        try {
          localStorage.removeItem("nexxa-coupon-code");
          setSavedLines(parseSavedForLater(localStorage.getItem(savedForLaterStorageKey(userId))));
        } catch {
          setSavedLines([]);
        }
      } else {
        // Visitante -> conta: salvos do visitante mesclam com os da conta
        // (maior quantidade por linha) e a chave do visitante é limpa.
        savedOwnerRef.current = userId;
        try {
          const accountSaved = parseSavedForLater(
            localStorage.getItem(savedForLaterStorageKey(userId)),
          );
          setSavedLines((cur) => mergeCarts(cur, accountSaved) as SavedForLaterLine[]);
          localStorage.removeItem(savedForLaterStorageKey(null));
        } catch {
          /* armazenamento indisponível: mantém a lista em memória */
        }
      }
      lastAccountRef.current = userId;
    }
    const mergeGuest = pendingMergeRef.current.mergeGuest;
    let cancelled = false;
    setSyncState("syncing");
    fetchAccountCartDetailed()
      .then(({ lines: remote, mode }) => {
        if (cancelled) return;
        remoteLines.current = remote;
        setSyncMode(mode);
        syncedFor.current = userId;
        pendingMergeRef.current = null;
        // Visitante -> conta mescla sem duplicar; troca A->B usa só B.
        setLines((cur) => (mergeGuest ? mergeCarts(cur, remote) : remote));
      })
      .catch(() => {
        if (cancelled) return;
        setSyncState("pending");
        window.setTimeout(() => setRetry((n) => n + 1), 5000);
      });
    return () => {
      cancelled = true;
    };
  }, [userId, hydrated, authLoading, retry]);

  useEffect(() => {
    if (!userId || syncedFor.current !== userId || !ready) return;
    // Fase 37: não sincroniza antes de hidratar os IDs — `kept` exclui o
    // ainda desconhecido e isso apagaria linhas da conta por engano.
    if (lines.some((l) => !byId(l.id) && !isKnownMissing(l.id))) return;
    const t = window.setTimeout(() => {
      // Manda o carrinho inteiro (com variação/peso): cart-sync tenta as
      // colunas novas e, se o backend ainda não as tem, grava só o que o
      // legado representa e devolve o resto como não sincronizado.
      // Peso precisa das gramas estimadas p/ gravar na conta (migration
      // 0014): vêm do item reconciliado; sem elas a linha fica local.
      const gramsByKey = new Map(
        [...view.items, ...view.unavailable]
          .filter((i) => i.estimatedGrams != null)
          .map((i) => [
            cartLineKey({ id: i.product.id, variantId: i.variantId, saleMode: i.saleMode }),
            i.estimatedGrams as number,
          ]),
      );
      const current = view.kept.map((l) => {
        const grams = gramsByKey.get(cartLineKey(l)) ?? l.estimatedGrams;
        return l.saleMode === "weight" && grams ? { ...l, estimatedGrams: grams } : l;
      });
      const keys = new Set(current.map(cartLineKey));
      const removed = remoteLines.current.filter((l) => !keys.has(cartLineKey(l)));
      setSyncState("syncing");
      pushAccountCart(userId, current, removed)
        .then((result) => {
          remoteLines.current = result.syncedLines;
          setSyncMode(result.mode);
          setUnsyncedCount(result.unsyncedLines.length);
          setSyncState(result.unsyncedLines.length ? "partial" : "synced");
        })
        .catch(() => {
          setSyncState("pending");
          window.setTimeout(() => setRetry((n) => n + 1), 5000);
        });
    }, 600);
    return () => window.clearTimeout(t);
  }, [view, userId, ready, retry, byId, lines]);

  const add = useCallback(
    (
      p: Product,
      opts?: { variantId?: string; saleMode?: SaleMode; qty?: number; silent?: boolean },
    ): number => {
      const saleMode = opts?.saleMode ?? getSaleMode(p);
      // Adição rápida sem escolha (complementos/busca/despensa): 1ª variação disponível.
      const variant = opts?.variantId ? findVariant(p, opts.variantId) : defaultVariant(p);
      const variantId = variant?.id;
      if (!isAvailable(p) || (variant && !isVariantAvailable(variant))) {
        if (!opts?.silent)
          toast.error(`${p.name}${variant ? ` (${variant.name})` : ""} está esgotado.`);
        return 0;
      }
      const key = cartLineKey({ id: p.id, variantId, saleMode });
      // linesRef (não a view): lote/recompra chama add em sequência sem
      // render entre chamadas; a view estaria velha e contaria errado.
      const inCart = linesRef.current.find((l) => cartLineKey(l) === key)?.qty ?? 0;
      const cfg = saleMode === "weight" ? getWeightConfig(p, variant) : null;
      const limit = cfg
        ? Math.min(maxWeightQty(cfg) ?? MAX_QTY, MAX_QTY)
        : Math.min(variant?.stock ?? p.stock ?? MAX_QTY, MAX_QTY);
      const wanted = Math.max(1, Math.floor(opts?.qty ?? 1));
      // Primeira adição por peso respeita o peso mínimo cadastrado.
      const increment = cfg && inCart === 0 ? Math.max(wanted, minWeightQty(cfg)) : wanted;
      if (inCart >= limit) {
        if (!opts?.silent)
          toast.warning(
            cfg
              ? `O máximo de ${p.name} por pedido é ${formatGrams(limit * cfg.stepGrams)}.`
              : `Temos só ${limit} unidade(s) de ${p.name} no momento.`,
          );
        return 0;
      }
      registerProducts([p]);
      const seenPrice = effectiveUnitPrice(p, { variantId, saleMode });
      const nextQty = Math.min(inCart + increment, limit);
      const estimatedGrams = cfg ? nextQty * cfg.stepGrams : undefined;
      const cur = linesRef.current;
      const found = cur.find((l) => cartLineKey(l) === key);
      const nextLines = found
        ? cur.map((l) =>
            cartLineKey(l) === key
              ? {
                  ...l,
                  qty: nextQty,
                  seenPrice,
                  ...(estimatedGrams ? { estimatedGrams } : {}),
                }
              : l,
          )
        : [
            ...cur,
            {
              id: p.id,
              qty: Math.min(increment, limit),
              seenPrice,
              ...(variantId ? { variantId } : {}),
              ...(saleMode === "weight" ? { saleMode } : {}),
              ...(estimatedGrams ? { estimatedGrams } : {}),
            },
          ];
      linesRef.current = nextLines;
      setLines(nextLines);
      if (!opts?.silent)
        toast.success(
          cfg
            ? `${p.name}: ≈${formatGrams(Math.min(inCart + increment, limit) * cfg.stepGrams)} (peso estimado) no carrinho`
            : `${p.name}${variant ? ` (${variant.name})` : ""} adicionado ao carrinho`,
          { duration: 1500 },
        );
      return nextQty - inCart;
    },
    [],
  );

  const pendingItems = useMemo(() => pendingCartLines(lines, byId, isKnownMissing), [lines, byId]);
  const savedForLater = useMemo<SavedForLaterEntry[]>(() => {
    const savedView = reconcile(savedLines, byId);
    const byKey = new Map(
      [...savedView.items, ...savedView.unavailable].map((i) => [
        cartLineKey({ id: i.product.id, variantId: i.variantId, saleMode: i.saleMode }),
        i,
      ]),
    );
    const unavailableKeys = new Set(
      savedView.unavailable.map((i) =>
        cartLineKey({ id: i.product.id, variantId: i.variantId, saleMode: i.saleMode }),
      ),
    );
    return savedLines.map((line) => {
      const key = cartLineKey(line);
      const item = byKey.get(key) ?? null;
      return {
        line,
        item,
        pending: !item && !isKnownMissing(line.id),
        unavailable: unavailableKeys.has(key),
      };
    });
  }, [savedLines, byId]);

  const value = useMemo<CartCtx>(() => {
    const findKey = (list: CartLine[], id: string, variantId?: string, saleMode?: SaleMode) =>
      list.find(
        (l) =>
          l.id === id &&
          (variantId === undefined || (l.variantId ?? undefined) === variantId) &&
          (saleMode === undefined || (l.saleMode ?? "unit") === saleMode),
      );
    // Remoção guarda o registro desfazível; o toast "Desfazer" é da UI.
    const remove = (id: string, variantId?: string, saleMode?: SaleMode) => {
      const key = cartLineKey({ id, variantId, saleMode });
      const result = removeCartLines(linesRef.current, (l) =>
        variantId || saleMode ? cartLineKey(l) === key : l.id === id,
      );
      if (result.lastRemoved) setLastRemoved(result.lastRemoved);
      setLines(result.lines);
    };
    const undoRemove = () => {
      if (!isUndoRemoveAvailable(lastRemoved)) {
        setLastRemoved(null);
        return false;
      }
      const result = restoreRemovedCart(linesRef.current, lastRemoved);
      if (result.restored) setLines(result.lines);
      setLastRemoved(null);
      return result.restored;
    };
    const setQty = (id: string, qty: number, variantId?: string, saleMode?: SaleMode) => {
      const p = byId(id);
      const mode = saleMode ?? (p ? getSaleMode(p) : "unit");
      const variant = p ? findVariant(p, variantId) : undefined;
      const cfg = p && mode === "weight" ? getWeightConfig(p, variant) : null;
      const limit = cfg
        ? Math.min(maxWeightQty(cfg) ?? MAX_QTY, MAX_QTY)
        : Math.min(variant?.stock ?? p?.stock ?? MAX_QTY, MAX_QTY);
      if (p && qty > limit)
        toast.warning(
          cfg
            ? `O máximo de ${p.name} por pedido é ${formatGrams(limit * cfg.stepGrams)}.`
            : `Temos só ${limit} unidade(s) de ${p.name} no momento.`,
        );
      const key = cartLineKey({ id, variantId, saleMode: mode });
      if (qty <= 0) {
        // Zerar a quantidade também é remoção desfazível.
        const result = removeCartLines(linesRef.current, (l) => cartLineKey(l) === key);
        if (result.lastRemoved) setLastRemoved(result.lastRemoved);
        setLines(result.lines);
        return;
      }
      const nextQty = Math.min(qty, limit);
      setLines((cur) =>
        cur.map((l) =>
          cartLineKey(l) === key
            ? {
                ...l,
                qty: nextQty,
                ...(cfg ? { estimatedGrams: nextQty * cfg.stepGrams } : {}),
              }
            : l,
        ),
      );
    };
    const acknowledgePrices = () =>
      setLines((cur) =>
        cur.map((l) => {
          const p = byId(l.id);
          return { ...l, seenPrice: p ? effectiveUnitPrice(p, l) : l.seenPrice };
        }),
      );
    return {
      items: view.items,
      unavailable: view.unavailable,
      notices: view.notices.filter((n) => n.kind !== "removed" || isKnownMissing(n.id)),
      removedCount,
      dismissRemoved: () => setRemovedCount(0),
      acknowledgePrices,
      add,
      remove,
      setQty,
      clear: () => {
        // Limpar tudo NÃO é desfazível de propósito.
        setLastRemoved(null);
        linesRef.current = [];
        setLines([]);
        setCouponCodeState(null);
        try {
          localStorage.removeItem("nexxa-coupon-code");
        } catch {
          /* ignore */
        }
      },
      clearOrdered: (orderedKeys: Iterable<string>) => {
        // Só o que entrou no pedido sai; indisponível fica (promessa da UI).
        setLastRemoved(null);
        const next = removeOrderedCartLines(linesRef.current, orderedKeys);
        linesRef.current = next;
        setLines(next);
        setCouponCodeState(null);
        try {
          localStorage.removeItem("nexxa-coupon-code");
        } catch {
          /* ignore */
        }
      },
      couponCode,
      setCouponCode: (code: string | null) => {
        const clean = code?.trim().toUpperCase().slice(0, 40) || null;
        setCouponCodeState(clean);
        try {
          if (clean) localStorage.setItem("nexxa-coupon-code", clean);
          else localStorage.removeItem("nexxa-coupon-code");
        } catch {
          /* ignore */
        }
      },
      count: view.count,
      subtotal: view.subtotal,
      savings: view.savings,
      subtotalBeforeSavings: view.subtotalBeforeSavings,
      lastRemoved,
      undoRemove,
      dismissLastRemoved: () => setLastRemoved(null),
      getSubstitutionSuggestions: (target, opts) =>
        suggestSubstitutions(target, products, {
          variantId: opts?.variantId,
          limit: opts?.limit,
          excludeIds: linesRef.current.map((l) => l.id).filter((id) => id !== target.id),
        }),
      savedAt,
      saveCart: () => {
        if (!linesRef.current.length) return null;
        const iso = new Date().toISOString();
        try {
          localStorage.setItem(STORAGE_KEY, serializeCart(linesRef.current, iso));
        } catch {
          return null;
        }
        restoredLinesJson.current = JSON.stringify(linesRef.current);
        setSavedAt(iso);
        return iso;
      },
      continueSavedCart: () => {
        try {
          const snapshot = parseSavedCart(localStorage.getItem(STORAGE_KEY));
          if (!canContinueSavedCart(snapshot)) return false;
          setLines((cur) => mergeCarts(cur, snapshot.lines));
          if (snapshot.savedAt) setSavedAt(snapshot.savedAt);
          return true;
        } catch {
          return false;
        }
      },
      syncState,
      syncMode,
      unsyncedCount,
      pendingItems,
      savedForLater,
      saveForLater: (id, variantId, saleMode) => {
        const line = findKey(linesRef.current, id, variantId, saleMode);
        if (!line) return;
        const result = saveLineForLater(linesRef.current, savedLines, cartLineKey(line));
        if (!result.moved) return;
        linesRef.current = result.lines;
        setLines(result.lines);
        setSavedLines(result.saved);
        toast.success("Item salvo para depois.");
      },
      moveSavedToCart: (id, variantId, saleMode) => {
        const entry = findKey(savedLines, id, variantId, saleMode);
        if (!entry) return;
        const product = byId(id);
        if (!product) {
          toast.warning("Ainda estamos confirmando este produto. Tente de novo em instantes.");
          return;
        }
        const variant = findVariant(product, entry.variantId);
        if (!isAvailable(product) || (variant && !isVariantAvailable(variant))) {
          toast.error(`${product.name} está esgotado e continua salvo para depois.`);
          return;
        }
        const result = moveSavedLineToCart(linesRef.current, savedLines, cartLineKey(entry));
        if (!result.moved) return;
        linesRef.current = result.lines;
        setLines(result.lines);
        setSavedLines(result.saved);
        toast.success(`${product.name} voltou para o carrinho.`);
      },
      removeSavedForLater: (id, variantId, saleMode) => {
        const entry = findKey(savedLines, id, variantId, saleMode);
        if (!entry) return;
        setSavedLines(removeSavedLine(savedLines, cartLineKey(entry)));
      },
      drawerOpen,
      setDrawerOpen,
    };
  }, [
    view,
    byId,
    products,
    removedCount,
    add,
    syncState,
    syncMode,
    unsyncedCount,
    lastRemoved,
    savedAt,
    drawerOpen,
    couponCode,
    pendingItems,
    savedForLater,
    savedLines,
  ]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useCart() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useCart deve ser usado dentro de CartProvider");
  return ctx;
}

export { WHATSAPP_NUMBER } from "@/config/store";
