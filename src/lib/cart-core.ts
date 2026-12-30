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
import { isAvailable, type Product } from "@/data/products";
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
  /**
   * Peso estimado total da linha (modo peso). Guardado para o sync com a
   * conta (a tabela exige gramas no modo peso) e para retomar o carrinho;
   * o valor cobrado continua vindo do catálogo/peso separado.
   */
  estimatedGrams?: number | undefined;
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
  const grams = Math.floor(Number(raw["estimatedGrams"] ?? raw["estimated_grams"]));
  return {
    id,
    qty: Math.min(qty, MAX_QTY),
    ...(Number.isFinite(price) && price > 0 ? { seenPrice: price } : {}),
    ...(variantId ? { variantId } : {}),
    ...(saleMode ? { saleMode } : {}),
    ...(saleMode && Number.isFinite(grams) && grams > 0 ? { estimatedGrams: grams } : {}),
  };
}

export type SavedCartSnapshot = {
  lines: CartLine[];
  /** ISO de quando foi salvo; null em carrinhos antigos (anteriores à Fase 23). */
  savedAt: string | null;
  version: 2;
};

const validIso = (v: unknown): string | null => {
  if (typeof v !== "string" || !v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

/**
 * Lê o carrinho salvo com o `savedAt` (Fase 23: "continuar de onde parou").
 * JSON inválido ou formato desconhecido vira carrinho vazio; `savedAt`
 * inválido/ausente vira null sem descartar as linhas (formato antigo).
 */
export function parseSavedCart(raw: string | null): SavedCartSnapshot {
  if (!raw) return { lines: [], savedAt: null, version: 2 };
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { lines: [], savedAt: null, version: 2 };
  }
  const list = Array.isArray(data)
    ? data
    : isObj(data) && Array.isArray(data["lines"])
      ? data["lines"]
      : [];
  return {
    lines: dedupe(list.map(toLine).filter((l): l is CartLine => l !== null)),
    savedAt: isObj(data) ? validIso(data["savedAt"] ?? data["saved_at"]) : null,
    version: 2,
  };
}

/** Lê o carrinho salvo; JSON inválido ou formato desconhecido vira carrinho vazio. */
export const parseStoredCart = (raw: string | null): CartLine[] => parseSavedCart(raw).lines;

export function serializeCart(lines: CartLine[], savedAt?: string | Date): string {
  const iso = savedAt instanceof Date ? validIso(savedAt.toISOString()) : validIso(savedAt);
  return JSON.stringify({ v: 2, lines, ...(iso ? { savedAt: iso } : {}) });
}

/** Salva explicitamente com carimbo de tempo (padrão: agora). */
export const serializeSavedCart = (lines: CartLine[], savedAt: string | Date = new Date()) =>
  serializeCart(lines, savedAt);

/** Idade do carrinho salvo em ms; null sem `savedAt` válido. Relógio adiantado conta como 0. */
export function savedCartAgeMs(
  snapshot: Pick<SavedCartSnapshot, "savedAt">,
  now: Date | number = new Date(),
): number | null {
  if (!snapshot.savedAt) return null;
  const t = Date.parse(snapshot.savedAt);
  if (!Number.isFinite(t)) return null;
  return Math.max(0, (now instanceof Date ? now.getTime() : now) - t);
}

/**
 * Dá para oferecer "continuar o carrinho salvo"? Precisa ter linhas; sem
 * `savedAt` (formato antigo) continua valendo. `maxAgeMs` é opcional — sem
 * ele não inventamos expiração para o carrinho do cliente.
 */
export function canContinueSavedCart(
  snapshot: SavedCartSnapshot,
  opts: { now?: Date | number; maxAgeMs?: number } = {},
): boolean {
  if (!snapshot.lines.length) return false;
  if (opts.maxAgeMs == null) return true;
  const age = savedCartAgeMs(snapshot, opts.now ?? new Date());
  return age == null || age <= opts.maxAgeMs;
}

/** Junta linhas repetidas do mesmo produto/variação/modo (fica a maior quantidade). */
export function dedupe(lines: CartLine[]): CartLine[] {
  const map = new Map<string, CartLine>();
  for (const l of lines) {
    const key = cartLineKey(l);
    const cur = map.get(key);
    // A linha vencedora (maior qty) leva junto as gramas estimadas dela.
    map.set(key, !cur || l.qty > cur.qty ? l : cur);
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
      cur
        ? {
            ...cur,
            qty: Math.max(cur.qty, l.qty),
            seenPrice: l.seenPrice ?? cur.seenPrice,
            // Gramas acompanham a quantidade vencedora (peso não descola).
            estimatedGrams:
              l.qty >= cur.qty
                ? (l.estimatedGrams ?? cur.estimatedGrams)
                : (cur.estimatedGrams ?? l.estimatedGrams),
          }
        : l,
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
    if (!isAvailable(p) || variantGone || (variant && !isVariantAvailable(variant))) {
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
  const savings = cartSavings(items);
  // Item por peso conta como 1 item (não como nº de incrementos/gramas).
  const count = items.reduce((s, i) => s + (i.saleMode === "weight" ? 1 : i.qty), 0);
  return {
    items,
    unavailable,
    notices,
    kept,
    subtotal,
    savings,
    subtotalBeforeSavings: Math.round((subtotal + savings) * 100) / 100,
    count,
  };
}

/* ------------------------------------------------------------------ */
/* Fase 23 — desfazer remoção, economia e sugestões de substituição    */
/* ------------------------------------------------------------------ */

/** Janela para desfazer uma remoção (a UI mostra o toast nesse intervalo). */
export const UNDO_REMOVE_WINDOW_MS = 10_000;

export type RemovedCartEntry = { line: CartLine; index: number };

/**
 * Última remoção desfazível. Guarda TODAS as linhas removidas de uma vez
 * (remover um produto sem indicar variação apaga as linhas dele) com a
 * posição original de cada uma, para restaurar no mesmo lugar.
 */
export type LastRemovedCart = {
  entries: RemovedCartEntry[];
  removedAt: string;
  expiresAt: string;
};

const toMs = (now: Date | number) => (now instanceof Date ? now.getTime() : now);

/**
 * Remove as linhas que casam com `match` e devolve o registro desfazível
 * (null se nada foi removido). Puro: quem chama guarda o `lastRemoved`.
 */
export function removeCartLines(
  lines: CartLine[],
  match: (line: CartLine) => boolean,
  now: Date | number = new Date(),
): { lines: CartLine[]; lastRemoved: LastRemovedCart | null } {
  const entries: RemovedCartEntry[] = [];
  const kept: CartLine[] = [];
  lines.forEach((line, index) => {
    if (match(line)) entries.push({ line, index });
    else kept.push(line);
  });
  if (!entries.length) return { lines: kept, lastRemoved: null };
  const t = toMs(now);
  return {
    lines: kept,
    lastRemoved: {
      entries,
      removedAt: new Date(t).toISOString(),
      expiresAt: new Date(t + UNDO_REMOVE_WINDOW_MS).toISOString(),
    },
  };
}

/**
 * Limpeza pós-pedido seletiva: remove SÓ as linhas que entraram no pedido
 * (chaves de `cartLineKey`). Item esgotado que a UI prometeu manter no
 * carrinho — e qualquer linha adicionada depois — continua. Puro/testável.
 */
export function removeOrderedCartLines(
  lines: CartLine[],
  orderedKeys: Iterable<string>,
): CartLine[] {
  const keys = new Set(orderedKeys);
  if (!keys.size) return lines;
  return lines.filter((l) => !keys.has(cartLineKey(l)));
}

export const isUndoRemoveAvailable = (
  lastRemoved: LastRemovedCart | null | undefined,
  now: Date | number = new Date(),
): boolean => !!lastRemoved?.entries.length && toMs(now) <= Date.parse(lastRemoved.expiresAt);

/**
 * Desfaz a remoção: linhas voltam à posição original. Se a mesma linha já
 * foi readicionada nesse meio-tempo, fica a MAIOR quantidade (desfazer duas
 * vezes / readicionar não dobra o carrinho). Fora da janela, não restaura.
 */
export function restoreRemovedCart(
  lines: CartLine[],
  lastRemoved: LastRemovedCart | null | undefined,
  now: Date | number = new Date(),
): { lines: CartLine[]; restored: boolean; expired: boolean } {
  if (!lastRemoved?.entries.length) return { lines, restored: false, expired: false };
  if (!isUndoRemoveAvailable(lastRemoved, now)) return { lines, restored: false, expired: true };
  const out = [...lines];
  for (const { line, index } of [...lastRemoved.entries].sort((a, b) => a.index - b.index)) {
    const at = out.findIndex((l) => cartLineKey(l) === cartLineKey(line));
    if (at >= 0) {
      const cur = out[at] as CartLine;
      out[at] = {
        ...cur,
        qty: Math.max(cur.qty, line.qty),
        seenPrice: line.seenPrice ?? cur.seenPrice,
      };
    } else {
      out.splice(Math.min(index, out.length), 0, line);
    }
  }
  return { lines: out, restored: true, expired: false };
}

/**
 * Economia já embutida no preço (oldPrice real do catálogo maior que o preço
 * vigente). Por peso fica fora: `oldPrice` legado é por unidade/embalagem e
 * multiplicá-lo por incrementos inventaria economia. Nunca negativa.
 */
export function cartSavings(
  items: Pick<CartItem, "qty" | "unitPrice" | "saleMode" | "variant" | "product">[],
): number {
  let cents = 0;
  for (const i of items) {
    if (i.saleMode === "weight") continue;
    const old = i.variant?.oldPrice ?? i.product.oldPrice;
    if (old != null && old > i.unitPrice) cents += Math.round((old - i.unitPrice) * i.qty * 100);
  }
  return cents / 100;
}

export type CartTotals = {
  subtotal: number;
  savings: number;
  /** Subtotal sem a economia (preço "de"), para exibição honesta. */
  subtotalBeforeSavings: number;
  savingsPercent: number;
  count: number;
};

export function cartTotals(items: CartItem[]): CartTotals {
  const subtotal = Math.round(items.reduce((s, i) => s + i.lineTotal, 0) * 100) / 100;
  const savings = cartSavings(items);
  const subtotalBeforeSavings = Math.round((subtotal + savings) * 100) / 100;
  return {
    subtotal,
    savings,
    subtotalBeforeSavings,
    savingsPercent:
      subtotalBeforeSavings > 0 ? Math.round((savings / subtotalBeforeSavings) * 1000) / 10 : 0,
    count: items.reduce((s, i) => s + (i.saleMode === "weight" ? 1 : i.qty), 0),
  };
}

export type SubstitutionReason =
  "same_product_variant" | "same_brand_and_category" | "same_category" | "same_brand";

export type SubstitutionSuggestion = {
  product: Product;
  variant?: ProductVariant;
  variantId?: string;
  saleMode: SaleMode;
  reason: SubstitutionReason;
  score: number;
  /** Preço vigente da sugestão menos o do item substituído (pode ser negativo). */
  priceDifference: number;
};

const normText = (v: string | undefined | null) =>
  (v ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();

const isProductAvailable = (p: Product) =>
  p.status !== "inactive" && p.status !== "archived" && isAvailable(p);

/**
 * Sugestões puras de substituição para um item (ex.: esgotado): outra
 * variação disponível do mesmo produto primeiro; depois mesma categoria
 * (mesma marca/subcategoria sobem no ranking) e, por último, só mesma marca.
 * Só entra quem está disponível de verdade (produto e variação). Ordenação
 * determinística: score, proximidade de preço, popularidade real (quando
 * existe) e nome — sem número inventado.
 */
export function suggestSubstitutions(
  target: Product,
  catalog: Product[],
  opts: {
    limit?: number | undefined;
    /** Variação do item substituído (para sugerir as outras do mesmo produto). */
    variantId?: string | undefined;
    excludeIds?: Iterable<string>;
  } = {},
): SubstitutionSuggestion[] {
  const limit = Math.max(0, Math.floor(opts.limit ?? 4));
  if (!limit) return [];
  const excluded = new Set(opts.excludeIds ?? []);
  const targetPrice = effectiveUnitPrice(target, { variantId: opts.variantId });
  const targetMode = getSaleMode(target);
  const out: (SubstitutionSuggestion & { popularity: number })[] = [];

  const push = (
    product: Product,
    variant: ProductVariant | undefined,
    reason: SubstitutionReason,
    base: number,
  ) => {
    const saleMode = getSaleMode(product);
    const price = effectiveUnitPrice(product, { variantId: variant?.id, saleMode });
    out.push({
      product,
      ...(variant ? { variant, variantId: variant.id } : {}),
      saleMode,
      reason,
      score: base + (saleMode === targetMode ? 5 : 0),
      priceDifference: Math.round((price - targetPrice) * 100) / 100,
      popularity: product.popularity ?? 0,
    });
  };

  // 1) Outra variação disponível do mesmo produto é a troca mais fiel.
  if (opts.variantId && isProductAvailable(target)) {
    for (const v of getVariants(target)) {
      if (v.id !== opts.variantId && isVariantAvailable(v))
        push(target, v, "same_product_variant", 100);
    }
  }

  const tCat = normText(target.category);
  const tBrand = normText(target.brand);
  const tSub = normText(target.subcategory ?? target.details?.subcategory);
  for (const p of catalog) {
    if (p.id === target.id || excluded.has(p.id) || !isProductAvailable(p)) continue;
    const sameCategory = !!tCat && normText(p.category) === tCat;
    const sameBrand = !!tBrand && normText(p.brand) === tBrand;
    if (!sameCategory && !sameBrand) continue;
    const variants = getVariants(p);
    const available = variants.filter(isVariantAvailable);
    if (variants.length && !available.length) continue;
    // Variação sugerida: a de preço mais próximo do item substituído.
    const variant = available.length
      ? [...available].sort(
          (a, b) =>
            Math.abs(effectiveUnitPrice(p, { variantId: a.id }) - targetPrice) -
            Math.abs(effectiveUnitPrice(p, { variantId: b.id }) - targetPrice),
        )[0]
      : undefined;
    const sameSub = !!tSub && normText(p.subcategory ?? p.details?.subcategory) === tSub;
    if (sameCategory && sameBrand) push(p, variant, "same_brand_and_category", sameSub ? 90 : 80);
    else if (sameCategory) push(p, variant, "same_category", sameSub ? 70 : 60);
    else push(p, variant, "same_brand", 50);
  }

  return out
    .sort(
      (a, b) =>
        b.score - a.score ||
        Math.abs(a.priceDifference) - Math.abs(b.priceDifference) ||
        b.popularity - a.popularity ||
        a.product.name.localeCompare(b.product.name, "pt-BR") ||
        a.product.id.localeCompare(b.product.id),
    )
    .slice(0, limit)
    .map(({ popularity: _popularity, ...s }) => s);
}

/** Alias com o nome que a UI costuma procurar. */
export const substitutionSuggestions = suggestSubstitutions;

/* ------------------------------------------------------------------ */
/* Etapa 09 — salvar para depois + item pendente visível               */
/* ------------------------------------------------------------------ */

/**
 * "Salvar para depois" mora fora do carrinho (não entra em subtotal nem
 * pedido), persistido por dono neste aparelho: visitante e cada conta têm
 * sua chave, para a troca de conta A→B nunca expor/mesclar a lista de A.
 */
export const SAVED_FOR_LATER_KEY_PREFIX = "mercado-matos-saved-for-later";
export const savedForLaterStorageKey = (ownerId: string | null) =>
  `${SAVED_FOR_LATER_KEY_PREFIX}:${ownerId ?? "guest"}`;

export type SavedForLaterLine = CartLine & { savedAt?: string | undefined };

export function parseSavedForLater(raw: string | null): SavedForLaterLine[] {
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
  const lines: SavedForLaterLine[] = [];
  for (const item of list) {
    const line = toLine(item);
    if (!line) continue;
    const savedAt = isObj(item) ? validIso(item["savedAt"] ?? item["saved_at"]) : null;
    lines.push({ ...line, ...(savedAt ? { savedAt } : {}) });
  }
  return dedupe(lines) as SavedForLaterLine[];
}

export const serializeSavedForLater = (lines: SavedForLaterLine[]) =>
  JSON.stringify({ v: 1, lines });

/** Move a linha do carrinho para "salvos para depois" (maior qty se já houver). */
export function saveLineForLater(
  lines: CartLine[],
  saved: SavedForLaterLine[],
  key: string,
  now: Date | number = new Date(),
): { lines: CartLine[]; saved: SavedForLaterLine[]; moved: boolean } {
  const line = lines.find((l) => cartLineKey(l) === key);
  if (!line) return { lines, saved, moved: false };
  const entry: SavedForLaterLine = { ...line, savedAt: new Date(toMs(now)).toISOString() };
  return {
    lines: lines.filter((l) => cartLineKey(l) !== key),
    saved: dedupe([...saved, entry]) as SavedForLaterLine[],
    moved: true,
  };
}

/** Devolve a linha salva ao carrinho somando à quantidade já presente. */
export function moveSavedLineToCart(
  lines: CartLine[],
  saved: SavedForLaterLine[],
  key: string,
): { lines: CartLine[]; saved: SavedForLaterLine[]; moved: boolean } {
  const entry = saved.find((l) => cartLineKey(l) === key);
  if (!entry) return { lines, saved, moved: false };
  const { savedAt: _savedAt, ...line } = entry;
  const existing = lines.find((l) => cartLineKey(l) === key);
  const next = existing
    ? lines.map((l) =>
        cartLineKey(l) === key ? { ...l, qty: Math.min(MAX_QTY, l.qty + line.qty) } : l,
      )
    : [...lines, line];
  return { lines: next, saved: saved.filter((l) => cartLineKey(l) !== key), moved: true };
}

export const removeSavedLine = (saved: SavedForLaterLine[], key: string) =>
  saved.filter((l) => cartLineKey(l) !== key);

/**
 * Linhas ainda não confirmadas pelo catálogo (produto não hidratado e
 * ausência não confirmada): ficam visíveis como "aguardando", fora do
 * subtotal, em vez de sumirem por falha transitória de rede.
 */
export function pendingCartLines(
  lines: CartLine[],
  byId: (id: string) => Product | undefined,
  isKnownMissing: (id: string) => boolean,
): CartLine[] {
  return lines.filter((l) => !byId(l.id) && !isKnownMissing(l.id));
}
