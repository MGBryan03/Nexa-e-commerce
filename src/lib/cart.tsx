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
  cartLineKey,
  effectiveUnitPrice,
  mergeCarts,
  parseStoredCart,
  reconcile,
  serializeCart,
  type CartItem,
  type CartLine,
  type CartNotice,
} from "@/lib/cart-core";
import { fetchAccountCart, pushAccountCart } from "@/lib/cart-sync";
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
  /** qty = unidades, ou incrementos de peso no modo "weight" (padrão: 1). */
  add: (p: Product, opts?: { variantId?: string; saleMode?: SaleMode; qty?: number }) => void;
  remove: (id: string, variantId?: string, saleMode?: SaleMode) => void;
  setQty: (id: string, qty: number, variantId?: string, saleMode?: SaleMode) => void;
  clear: () => void;
  count: number;
  subtotal: number;
  syncState: SyncState;
  /** Fase 22: só o código do cupom (nunca desconto confiado do cliente). */
  couponCode: string | null;
  setCouponCode: (code: string | null) => void;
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
  const [retry, setRetry] = useState(0);
  const { byId, ready } = useCatalog();
  const { user, loading: authLoading } = useAuth();
  const userId = user?.id ?? null;

  // 1) Recupera o carrinho local (JSON inválido/antigo é tratado em parseStoredCart).
  useEffect(() => {
    try {
      setLines(parseStoredCart(localStorage.getItem(STORAGE_KEY)));
      const savedCoupon = localStorage.getItem("nexxa-coupon-code");
      if (savedCoupon) setCouponCodeState(savedCoupon.slice(0, 40));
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
        setCouponCodeState(null);
        try {
          localStorage.removeItem("nexxa-coupon-code");
        } catch {
          /* ignore */
        }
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
      // A tabela da conta ainda guarda só produto+qty: linhas com variação ou
      // por peso ficam neste aparelho até o backend ganhar essas colunas.
      const current = view.kept.filter((l) => !l.variantId && l.saleMode !== "weight");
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

  const add = useCallback(
    (p: Product, opts?: { variantId?: string; saleMode?: SaleMode; qty?: number }) => {
      const saleMode = opts?.saleMode ?? getSaleMode(p);
      // Adição rápida sem escolha (complementos/busca/despensa): 1ª variação disponível.
      const variant = opts?.variantId ? findVariant(p, opts.variantId) : defaultVariant(p);
      const variantId = variant?.id;
      if (p.stock === 0 || (variant && !isVariantAvailable(variant))) {
        toast.error(`${p.name}${variant ? ` (${variant.name})` : ""} está esgotado.`);
        return;
      }
      const key = cartLineKey({ id: p.id, variantId, saleMode });
      const inCart =
        viewRef.current.items.find(
          (i) =>
            cartLineKey({ id: i.product.id, variantId: i.variantId, saleMode: i.saleMode }) === key,
        )?.qty ?? 0;
      const cfg = saleMode === "weight" ? getWeightConfig(p, variant) : null;
      const limit = cfg
        ? Math.min(maxWeightQty(cfg) ?? MAX_QTY, MAX_QTY)
        : Math.min(variant?.stock ?? p.stock ?? MAX_QTY, MAX_QTY);
      const wanted = Math.max(1, Math.floor(opts?.qty ?? 1));
      // Primeira adição por peso respeita o peso mínimo cadastrado.
      const increment = cfg && inCart === 0 ? Math.max(wanted, minWeightQty(cfg)) : wanted;
      if (inCart >= limit) {
        toast.warning(
          cfg
            ? `O máximo de ${p.name} por pedido é ${formatGrams(limit * cfg.stepGrams)}.`
            : `Temos só ${limit} unidade(s) de ${p.name} no momento.`,
        );
        return;
      }
      const seenPrice = effectiveUnitPrice(p, { variantId, saleMode });
      setLines((cur) => {
        const found = cur.find((l) => cartLineKey(l) === key);
        if (found)
          return cur.map((l) =>
            cartLineKey(l) === key
              ? { ...l, qty: Math.min(inCart + increment, limit), seenPrice }
              : l,
          );
        return [
          ...cur,
          {
            id: p.id,
            qty: Math.min(increment, limit),
            seenPrice,
            ...(variantId ? { variantId } : {}),
            ...(saleMode === "weight" ? { saleMode } : {}),
          },
        ];
      });
      toast.success(
        cfg
          ? `${p.name}: ≈${formatGrams(Math.min(inCart + increment, limit) * cfg.stepGrams)} (peso estimado) no carrinho`
          : `${p.name}${variant ? ` (${variant.name})` : ""} adicionado ao carrinho`,
        { duration: 1500 },
      );
    },
    [],
  );

  const value = useMemo<CartCtx>(() => {
    const remove = (id: string, variantId?: string, saleMode?: SaleMode) =>
      setLines((cur) =>
        variantId || saleMode
          ? cur.filter((l) => cartLineKey(l) !== cartLineKey({ id, variantId, saleMode }))
          : cur.filter((l) => l.id !== id),
      );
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
      setLines((cur) =>
        qty <= 0
          ? cur.filter((l) => cartLineKey(l) !== key)
          : cur.map((l) => (cartLineKey(l) === key ? { ...l, qty: Math.min(qty, limit) } : l)),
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
      notices: view.notices,
      removedCount,
      dismissRemoved: () => setRemovedCount(0),
      acknowledgePrices,
      add,
      remove,
      setQty,
      clear: () => {
        setLines([]);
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
      syncState,
      drawerOpen,
      setDrawerOpen,
    };
  }, [view, byId, removedCount, add, syncState, drawerOpen, couponCode]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useCart() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useCart deve ser usado dentro de CartProvider");
  return ctx;
}

export { WHATSAPP_NUMBER } from "@/config/store";
