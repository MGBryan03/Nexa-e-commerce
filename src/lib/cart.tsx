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
import type { Product } from "@/data/products";
import { useCatalog } from "@/lib/catalog";
import { useAuth } from "@/lib/auth";
import {
  MAX_QTY,
  STORAGE_KEY,
  mergeCarts,
  parseStoredCart,
  reconcile,
  serializeCart,
  type CartItem,
  type CartLine,
  type CartNotice,
} from "@/lib/cart-core";
import { fetchAccountCart, pushAccountCart } from "@/lib/cart-sync";

export type { CartItem, CartNotice } from "@/lib/cart-core";

/** idle = só neste aparelho; synced = salvo na conta; pending = aguardando conexão. */
export type SyncState = "idle" | "syncing" | "synced" | "pending";

type CartCtx = {
  /** Itens disponíveis (entram no subtotal e no pedido). */
  items: CartItem[];
  /** Itens esgotados que continuam no carrinho até o cliente remover. */
  unavailable: CartItem[];
  notices: CartNotice[];
  removedCount: number;
  dismissRemoved: () => void;
  acknowledgePrices: () => void;
  add: (p: Product) => void;
  remove: (id: string) => void;
  setQty: (id: string, qty: number) => void;
  clear: () => void;
  count: number;
  subtotal: number;
  syncState: SyncState;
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
  const [syncState, setSyncState] = useState<SyncState>("idle");
  const [retry, setRetry] = useState(0);
  const { byId, ready } = useCatalog();
  const { user, loading: authLoading } = useAuth();
  const userId = user?.id ?? null;

  // 1) Recupera o carrinho local (JSON inválido/antigo é tratado em parseStoredCart).
  useEffect(() => {
    try {
      setLines(parseStoredCart(localStorage.getItem(STORAGE_KEY)));
    } catch {
      /* armazenamento indisponível */
    }
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    try {
      localStorage.setItem(STORAGE_KEY, serializeCart(lines));
    } catch {
      /* ignore */
    }
  }, [lines, hydrated]);

  const view = useMemo(() => reconcile(lines, byId), [lines, byId]);

  // 2) Produtos que saíram do catálogo são retirados (só com catálogo carregado).
  useEffect(() => {
    if (!ready || view.kept.length === lines.length) return;
    setRemovedCount((n) => n + lines.length - view.kept.length);
    setLines(view.kept);
  }, [ready, view.kept, lines.length]);

  // 3) Sincronização com a conta.
  const syncedFor = useRef<string | null>(null);
  const remoteIds = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!hydrated || authLoading) return;
    if (!userId) {
      if (syncedFor.current) {
        // Saiu da conta: o carrinho da conta não fica exposto neste aparelho.
        syncedFor.current = null;
        remoteIds.current = new Set();
        setLines([]);
      }
      setSyncState("idle");
      return;
    }
    if (syncedFor.current === userId) return;
    let cancelled = false;
    setSyncState("syncing");
    fetchAccountCart()
      .then((remote) => {
        if (cancelled) return;
        remoteIds.current = new Set(remote.map((l) => l.id));
        syncedFor.current = userId;
        setLines((cur) => mergeCarts(cur, remote));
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
    const t = window.setTimeout(() => {
      const current = view.kept;
      const ids = new Set(current.map((l) => l.id));
      const removed = [...remoteIds.current].filter((id) => !ids.has(id));
      setSyncState("syncing");
      pushAccountCart(userId, current, removed)
        .then(() => {
          remoteIds.current = ids;
          setSyncState("synced");
        })
        .catch(() => {
          setSyncState("pending");
          window.setTimeout(() => setRetry((n) => n + 1), 5000);
        });
    }, 600);
    return () => window.clearTimeout(t);
  }, [view.kept, userId, ready, retry]);

  const viewRef = useRef(view);
  viewRef.current = view;

  const add = useCallback((p: Product) => {
    if (p.stock === 0) {
      toast.error(`${p.name} está esgotado.`);
      return;
    }
    const inCart = viewRef.current.items.find((i) => i.product.id === p.id)?.qty ?? 0;
    const limit = Math.min(p.stock ?? MAX_QTY, MAX_QTY);
    if (inCart >= limit) {
      toast.warning(`Temos só ${limit} unidade(s) de ${p.name} no momento.`);
      return;
    }
    setLines((cur) => {
      const found = cur.find((l) => l.id === p.id);
      if (found)
        return cur.map((l) =>
          l.id === p.id ? { ...l, qty: Math.min(inCart + 1, limit), seenPrice: p.price } : l,
        );
      return [...cur, { id: p.id, qty: 1, seenPrice: p.price }];
    });
    toast.success(`${p.name} adicionado ao carrinho`, { duration: 1500 });
  }, []);

  const value = useMemo<CartCtx>(() => {
    const remove = (id: string) => setLines((cur) => cur.filter((l) => l.id !== id));
    const setQty = (id: string, qty: number) => {
      const p = byId(id);
      const limit = Math.min(p?.stock ?? MAX_QTY, MAX_QTY);
      if (p && qty > limit) toast.warning(`Temos só ${limit} unidade(s) de ${p.name} no momento.`);
      setLines((cur) =>
        qty <= 0
          ? cur.filter((l) => l.id !== id)
          : cur.map((l) => (l.id === id ? { ...l, qty: Math.min(qty, limit) } : l)),
      );
    };
    const acknowledgePrices = () =>
      setLines((cur) => cur.map((l) => ({ ...l, seenPrice: byId(l.id)?.price ?? l.seenPrice })));
    return {
      items: view.items,
      unavailable: view.unavailable,
      notices: view.notices,
      removedCount,
      dismissRemoved: () => setRemovedCount(0),
      acknowledgePrices,
      add,
      remove,
      setQty,
      clear: () => setLines([]),
      count: view.count,
      subtotal: view.subtotal,
      syncState,
      drawerOpen,
      setDrawerOpen,
    };
  }, [view, byId, removedCount, add, syncState, drawerOpen]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useCart() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useCart deve ser usado dentro de CartProvider");
  return ctx;
}

export { WHATSAPP_NUMBER } from "@/config/store";
