import { formatBRL, stockStateOf, type Product, type StoreBranding } from "@/data/products";

/** Regras puras da UI Fase 24/25 — sem inventar preço, estoque, frete ou nutrição. */

export type UnitPrice = { value: number; label: string; basis: "kg" | "l" | "un" };

export function productSavings(p: Pick<Product, "price" | "oldPrice">): number {
  return p.oldPrice != null && p.oldPrice > p.price ? p.oldPrice - p.price : 0;
}

/** Preço comparável só com peso/volume/pack cadastrados (ou venda por peso). */
export function unitPriceOf(p: Product): UnitPrice | null {
  if (p.saleMode === "weight") {
    const value = p.pricePerKg ?? p.price;
    return value > 0 ? { value, basis: "kg", label: `${formatBRL(value)}/kg` } : null;
  }
  if (p.weightGrams && p.weightGrams > 0) {
    const value = p.price / (p.weightGrams / 1000);
    return { value, basis: "kg", label: `${formatBRL(value)}/kg` };
  }
  if (p.volumeMl && p.volumeMl > 0) {
    const value = p.price / (p.volumeMl / 1000);
    return { value, basis: "l", label: `${formatBRL(value)}/L` };
  }
  if (p.packQty && p.packQty > 1) {
    const value = p.price / p.packQty;
    return { value, basis: "un", label: `${formatBRL(value)}/un na embalagem` };
  }
  return null;
}

export function compareBySavings(a: Product, b: Product): number {
  return (
    productSavings(b) - productSavings(a) ||
    (b.oldPrice && b.oldPrice > b.price ? 1 - b.price / b.oldPrice : 0) -
      (a.oldPrice && a.oldPrice > a.price ? 1 - a.price / a.oldPrice : 0) ||
    a.name.localeCompare(b.name, "pt-BR")
  );
}

export function compareByUnitPrice(a: Product, b: Product): number {
  const ua = unitPriceOf(a);
  const ub = unitPriceOf(b);
  if (!ua && !ub) return a.name.localeCompare(b.name, "pt-BR");
  if (!ua) return 1; // sem peso/volume cadastrado vai para o fim, sem chute
  if (!ub) return -1;
  return ua.value - ub.value || a.name.localeCompare(b.name, "pt-BR");
}

export const hideOutOfStock = (p: Product) => stockStateOf(p) !== "out_of_stock";

/** Histórico: digitação substitui; avanço explícito de página empilha. */
export function historyModeForChange(
  previous: { q: string; page: number },
  next: { q: string; page: number },
  explicit?: "push" | "replace",
): "push" | "replace" {
  if (explicit) return explicit;
  if (next.page !== previous.page) return "push";
  if (next.q !== previous.q) return "replace";
  return "push";
}

export const RECENT_PRODUCTS_KEY = "mercado-matos-recent-products";
export const RECENT_PRODUCTS_MAX = 50;

export function parseRecentIds(raw: string | null): string[] {
  try {
    const value: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(value)) return [];
    return [...new Set(value.filter((v): v is string => typeof v === "string" && !!v))].slice(
      0,
      RECENT_PRODUCTS_MAX,
    );
  } catch {
    return [];
  }
}

export function nextRecentIds(current: string[], productId: string): string[] {
  if (!productId) return current;
  return [productId, ...current.filter((id) => id !== productId)].slice(0, RECENT_PRODUCTS_MAX);
}

export function readRecentIds(storage?: Pick<Storage, "getItem">): string[] {
  try {
    return parseRecentIds((storage ?? localStorage).getItem(RECENT_PRODUCTS_KEY));
  } catch {
    return [];
  }
}

export function recordRecentProduct(productId: string): string[] {
  const next = nextRecentIds(readRecentIds(), productId);
  try {
    localStorage.setItem(RECENT_PRODUCTS_KEY, JSON.stringify(next));
    window.dispatchEvent(new CustomEvent("mm-recent-products", { detail: next }));
  } catch {
    /* storage indisponível: recentes simplesmente não persistem */
  }
  return next;
}

export type StoreOperationView = {
  state: NonNullable<StoreBranding["operationState"]>;
  label: string;
  className: string;
  acceptsOrders: boolean;
  message: string;
};

export function storeOperationView(store?: StoreBranding): StoreOperationView | null {
  const state = store?.operationState ?? (store?.ordersPaused ? "temporarily_closed" : "open");
  if (state === "open") return null;
  const expected = store?.pauseExpectedReturnAt
    ? new Date(store.pauseExpectedReturnAt).toLocaleString("pt-BR", {
        day: "2-digit",
        month: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      })
    : null;
  const fallback =
    state === "restricted"
      ? "A loja está funcionando com restrições e pode demorar mais que o normal."
      : state === "maintenance"
        ? "A loja está em manutenção e não está recebendo pedidos novos."
        : "A loja está temporariamente sem receber pedidos novos.";
  return {
    state,
    label:
      state === "restricted"
        ? "Funcionando com restrições"
        : state === "maintenance"
          ? "Em manutenção"
          : "Temporariamente fechada",
    className:
      state === "restricted"
        ? "border-amber-500/50 bg-amber-500/15 text-foreground"
        : state === "maintenance"
          ? "border-neutral-800 bg-neutral-900 text-white"
          : "border-primary/40 bg-primary/10 text-foreground",
    acceptsOrders: state === "restricted",
    message: `${store?.ordersPausedMessage?.trim() || fallback}${
      expected ? ` Previsão de retorno: ${expected}.` : ""
    } Você pode continuar montando seu carrinho e ver suas compras anteriores.`,
  };
}

/** CSV seguro p/ planilha (fórmula neutralizada), usado nas exportações admin. */
export function rowsToCsv(rows: Record<string, unknown>[]): string {
  if (!rows.length) return "\uFEFF";
  const fields = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const cell = (v: unknown) => {
    let s = v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
    if (/^[=+@-]/.test(s)) s = `'${s}`;
    return `"${s.replaceAll('"', '""')}"`;
  };
  return `\uFEFF${[fields.join(","), ...rows.map((r) => fields.map((f) => cell(r[f])).join(","))].join("\r\n")}`;
}

export type CartComparison = {
  currentTotal: number;
  lastTotal: number;
  difference: number;
  common: number;
  onlyCurrent: number;
  onlyLast: number;
};

export function compareCartWithLastOrder(
  current: { productId: string; total: number }[],
  last: { total: number; items: { productId: string }[] },
): CartComparison {
  const currentIds = new Set(current.map((i) => i.productId));
  const lastIds = new Set(last.items.map((i) => i.productId));
  const currentTotal = current.reduce((sum, i) => sum + i.total, 0);
  return {
    currentTotal,
    lastTotal: last.total,
    difference: currentTotal - last.total,
    common: [...currentIds].filter((id) => lastIds.has(id)).length,
    onlyCurrent: [...currentIds].filter((id) => !lastIds.has(id)).length,
    onlyLast: [...lastIds].filter((id) => !currentIds.has(id)).length,
  };
}

/** Sugestão de frete grátis: só produto real disponível que cobre o que falta. */
export function freeShippingSuggestions(
  products: Product[],
  remaining: number,
  inCartIds: Set<string>,
  max = 3,
): Product[] {
  if (!(remaining > 0)) return [];
  return products
    .filter((p) => !inCartIds.has(p.id) && hideOutOfStock(p) && p.price >= remaining)
    .sort((a, b) => a.price - b.price || a.name.localeCompare(b.name, "pt-BR"))
    .slice(0, max);
}
