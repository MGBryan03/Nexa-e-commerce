/**
 * Regras puras do carrinho (sem React, sem rede) — testáveis isoladamente.
 * O carrinho guarda só ID, quantidade e o último preço que o cliente viu;
 * preço, estoque e disponibilidade sempre vêm do catálogo atual.
 */
import type { Product } from "@/data/products";

export type CartLine = { id: string; qty: number; seenPrice?: number | undefined };
export type CartItem = { product: Product; qty: number };

export type CartNotice =
  | { kind: "price"; id: string; name: string; from: number; to: number }
  | { kind: "unavailable"; id: string; name: string }
  | { kind: "capped"; id: string; name: string; qty: number }
  | { kind: "removed"; id: string };

export const MAX_QTY = 999;
export const STORAGE_KEY = "mercado-matos-cart";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

function toLine(raw: unknown): CartLine | null {
  if (!isObj(raw)) return null;
  // v1: { product: Product, qty }   v2: { id, qty, seenPrice }
  const product = isObj(raw["product"]) ? raw["product"] : null;
  const id =
    typeof raw["id"] === "string"
      ? raw["id"]
      : typeof product?.["id"] === "string"
        ? product["id"]
        : null;
  const qty = Math.floor(Number(raw["qty"]));
  if (!id || !Number.isFinite(qty) || qty < 1) return null;
  const price = Number(raw["seenPrice"] ?? product?.["price"]);
  return {
    id,
    qty: Math.min(qty, MAX_QTY),
    ...(Number.isFinite(price) && price > 0 ? { seenPrice: price } : {}),
  };
}

/** Lê o carrinho salvo; JSON inválido ou formato desconhecido vira carrinho vazio. */
export function parseStoredCart(raw: string | null): CartLine[] {
  if (!raw) return [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  const list = Array.isArray(data)
    ? data
    : isObj(data) && Array.isArray(data["lines"])
      ? data["lines"]
      : [];
  return dedupe(list.map(toLine).filter((l): l is CartLine => l !== null));
}

export const serializeCart = (lines: CartLine[]) => JSON.stringify({ v: 2, lines });

/** Junta linhas repetidas do mesmo produto (fica a maior quantidade). */
export function dedupe(lines: CartLine[]): CartLine[] {
  const map = new Map<string, CartLine>();
  for (const l of lines) {
    const cur = map.get(l.id);
    map.set(l.id, cur ? { ...cur, qty: Math.max(cur.qty, l.qty) } : l);
  }
  return [...map.values()];
}

/**
 * Mescla carrinho de visitante com o da conta. Mesmo produto nos dois:
 * fica a MAIOR quantidade (não soma — evita dobrar ao entrar em outro aparelho).
 */
export function mergeCarts(guest: CartLine[], account: CartLine[]): CartLine[] {
  const map = new Map<string, CartLine>();
  for (const l of account) map.set(l.id, l);
  for (const l of guest) {
    const cur = map.get(l.id);
    map.set(
      l.id,
      cur ? { ...cur, qty: Math.max(cur.qty, l.qty), seenPrice: l.seenPrice ?? cur.seenPrice } : l,
    );
  }
  return [...map.values()];
}

/** Confronta o carrinho com o catálogo atual. */
export function reconcile(lines: CartLine[], byId: (id: string) => Product | undefined) {
  const items: CartItem[] = [];
  const unavailable: CartItem[] = [];
  const notices: CartNotice[] = [];
  const kept: CartLine[] = [];
  for (const l of lines) {
    const p = byId(l.id);
    if (!p) {
      notices.push({ kind: "removed", id: l.id });
      continue;
    }
    kept.push(l);
    if (p.stock === 0) {
      unavailable.push({ product: p, qty: l.qty });
      notices.push({ kind: "unavailable", id: p.id, name: p.name });
      continue;
    }
    let qty = l.qty;
    if (p.stock != null && qty > p.stock) {
      qty = p.stock;
      notices.push({ kind: "capped", id: p.id, name: p.name, qty });
    }
    if (l.seenPrice != null && Math.abs(l.seenPrice - p.price) >= 0.005)
      notices.push({ kind: "price", id: p.id, name: p.name, from: l.seenPrice, to: p.price });
    items.push({ product: p, qty });
  }
  const subtotal = Math.round(items.reduce((s, i) => s + i.qty * i.product.price, 0) * 100) / 100;
  const count = items.reduce((s, i) => s + i.qty, 0);
  return { items, unavailable, notices, kept, subtotal, count };
}
