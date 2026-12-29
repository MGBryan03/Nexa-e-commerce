/**
 * Regras puras do carrinho (sem React, sem rede) — testáveis isoladamente.
 * O carrinho guarda só ID, quantidade e o último preço que o cliente viu;
 * preço, estoque e disponibilidade sempre vêm do catálogo atual.
 *
 * Fase 17: a linha pode ter `variantId` (variação escolhida) e `saleMode`.
 * No modo "weight", `qty` é o número de incrementos de peso (ver
 * `@/lib/product-sale`); o valor da linha é estimado pelo peso.
 * Linhas antigas, sem variantId/saleMode, continuam válidas (unidade).
 */
import type { Product } from "@/data/products";
import {
  estimatedGrams,
  findVariant,
  getSaleMode,
  getVariants,
  getWeightConfig,
  isVariantAvailable,
  maxWeightQty,
  weightLineTotal,
  type ProductVariant,
  type SaleMode,
} from "@/lib/product-sale";

export type { SaleMode };

export type CartLine = {
  id: string;
  qty: number;
  seenPrice?: number | undefined;
  variantId?: string | undefined;
  saleMode?: SaleMode | undefined;
};

export type CartItem = {
  product: Product;
  qty: number;
  variantId?: string;
  variant?: ProductVariant;
  saleMode: SaleMode;
  /** Preço vigente: por unidade, ou por kg no modo peso. */
  unitPrice: number;
  /** Total da linha (estimado no modo peso), em centavos arredondados. */
  lineTotal: number;
  /** Peso estimado em gramas (só no modo peso). */
  estimatedGrams?: number;
};

export type CartNotice =
  | { kind: "price"; id: string; name: string; from: number; to: number; variantId?: string }
  | { kind: "unavailable"; id: string; name: string; variantId?: string }
  | { kind: "capped"; id: string; name: string; qty: number; variantId?: string }
  | { kind: "removed"; id: string };

export const MAX_QTY = 999;
/** Chave antiga mantida de propósito: não perder o carrinho salvo dos clientes. */
export const STORAGE_KEY = "mercado-matos-cart";

/** Identidade da linha: mesmo produto em variações/modos diferentes são linhas distintas. */
export const cartLineKey = (l: Pick<CartLine, "id" | "variantId" | "saleMode">) =>
  `${l.id}::${l.variantId ?? ""}::${l.saleMode ?? "unit"}`;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

function toLine(raw: unknown): CartLine | null {
  if (!isObj(raw)) return null;
  // v1: { product: Product, qty }   v2: { id, qty, seenPrice, variantId?, saleMode? }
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
  const variantId =
    typeof raw["variantId"] === "string" && raw["variantId"]
      ? raw["variantId"]
      : typeof raw["variant_id"] === "string" && raw["variant_id"]
        ? raw["variant_id"]
        : undefined;
  const saleMode =
    raw["saleMode"] === "weight" || raw["sale_mode"] === "weight" ? ("weight" as const) : undefined;
  return {
    id,
    qty: Math.min(qty, MAX_QTY),
    ...(Number.isFinite(price) && price > 0 ? { seenPrice: price } : {}),
    ...(variantId ? { variantId } : {}),
    ...(saleMode ? { saleMode } : {}),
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

/** Junta linhas repetidas do mesmo produto/variação/modo (fica a maior quantidade). */
export function dedupe(lines: CartLine[]): CartLine[] {
  const map = new Map<string, CartLine>();
  for (const l of lines) {
    const key = cartLineKey(l);
    const cur = map.get(key);
    map.set(key, cur ? { ...cur, qty: Math.max(cur.qty, l.qty) } : l);
  }
  return [...map.values()];
}

/**
 * Mescla carrinho de visitante com o da conta. Mesma linha nos dois:
 * fica a MAIOR quantidade (não soma — evita dobrar ao entrar em outro aparelho).
 */
export function mergeCarts(guest: CartLine[], account: CartLine[]): CartLine[] {
  const map = new Map<string, CartLine>();
  for (const l of account) map.set(cartLineKey(l), l);
  for (const l of guest) {
    const key = cartLineKey(l);
    const cur = map.get(key);
    map.set(
      key,
      cur ? { ...cur, qty: Math.max(cur.qty, l.qty), seenPrice: l.seenPrice ?? cur.seenPrice } : l,
    );
  }
  return [...map.values()];
}

/** Preço vigente da linha: variação manda; no peso, é o preço por kg. */
export function effectiveUnitPrice(
  p: Product,
  line: Pick<CartLine, "variantId" | "saleMode">,
): number {
  const variant = findVariant(p, line.variantId);
  const mode = line.saleMode ?? getSaleMode(p);
  if (mode === "weight") return getWeightConfig(p, variant).pricePerKg;
  return variant?.price ?? p.price;
}

function toItem(p: Product, l: CartLine, qty: number): CartItem {
  const variant = findVariant(p, l.variantId);
  const saleMode = l.saleMode ?? getSaleMode(p);
  const unitPrice = effectiveUnitPrice(p, l);
  if (saleMode === "weight") {
    const cfg = getWeightConfig(p, variant);
    return {
      product: p,
      qty,
      ...(l.variantId ? { variantId: l.variantId } : {}),
      ...(variant ? { variant } : {}),
      saleMode,
      unitPrice,
      lineTotal: weightLineTotal(qty, cfg),
      estimatedGrams: estimatedGrams(qty, cfg),
    };
  }
  return {
    product: p,
    qty,
    ...(l.variantId ? { variantId: l.variantId } : {}),
    ...(variant ? { variant } : {}),
    saleMode,
    unitPrice,
    lineTotal: Math.round(qty * unitPrice * 100) / 100,
  };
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
    const variant = findVariant(p, l.variantId);
    // Variação que existia e sumiu do catálogo: não cobrar pelo preço errado.
    // (Se o catálogo ainda não expõe variações, a linha segue pelo produto.)
    const variantGone = !!l.variantId && getVariants(p).length > 0 && !variant;
    if (p.stock === 0 || variantGone || (variant && !isVariantAvailable(variant))) {
      unavailable.push(toItem(p, l, l.qty));
      notices.push({
        kind: "unavailable",
        id: p.id,
        name: variant ? `${p.name} (${variant.name})` : p.name,
        ...(l.variantId ? { variantId: l.variantId } : {}),
      });
      continue;
    }
    const saleMode = l.saleMode ?? getSaleMode(p);
    let qty = l.qty;
    if (saleMode === "weight") {
      // Estoque em unidades não limita peso; o teto é o peso máximo cadastrado.
      const max = maxWeightQty(getWeightConfig(p, variant));
      if (max != null && qty > max) {
        qty = max;
        notices.push({
          kind: "capped",
          id: p.id,
          name: p.name,
          qty,
          ...(l.variantId ? { variantId: l.variantId } : {}),
        });
      }
    } else {
      const stock = variant?.stock ?? p.stock;
      if (stock != null && qty > stock) {
        qty = stock;
        notices.push({
          kind: "capped",
          id: p.id,
          name: variant ? `${p.name} (${variant.name})` : p.name,
          qty,
          ...(l.variantId ? { variantId: l.variantId } : {}),
        });
      }
    }
    const unitPrice = effectiveUnitPrice(p, l);
    if (l.seenPrice != null && Math.abs(l.seenPrice - unitPrice) >= 0.005)
      notices.push({
        kind: "price",
        id: p.id,
        name: variant ? `${p.name} (${variant.name})` : p.name,
        from: l.seenPrice,
        to: unitPrice,
        ...(l.variantId ? { variantId: l.variantId } : {}),
      });
    items.push(toItem(p, l, qty));
  }
  const subtotal = Math.round(items.reduce((s, i) => s + i.lineTotal, 0) * 100) / 100;
  // Item por peso conta como 1 item (não como nº de incrementos/gramas).
  const count = items.reduce((s, i) => s + (i.saleMode === "weight" ? 1 : i.qty), 0);
  return { items, unavailable, notices, kept, subtotal, count };
}
