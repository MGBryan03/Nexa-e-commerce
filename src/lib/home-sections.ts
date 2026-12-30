/**
 * Vitrine inicial curta (Etapa 05): no máximo três seções de produtos —
 * ofertas (só quando há oferta válida), destaques e novidades — sem
 * repetir o mesmo SKU entre seções. Regras puras, testadas isoladamente;
 * a home só renderiza o que vier daqui (4 no celular / 8 no desktop via CSS).
 */
import type { Product } from "@/data/products";
import { isSearchable } from "@/lib/catalog-search";

/** Teto por seção (desktop); o celular esconde além de 4 via CSS. */
export const HOME_SECTION_LIMIT = 8;

export type HomeSections = {
  offers: Product[];
  highlights: Product[];
  news: Product[];
};

/**
 * Oferta válida: preço "de" finito e maior que o preço vigente (> 0).
 * `oldPrice` igual/menor/NaN não é oferta e nunca vira preço riscado.
 */
export function validOldPrice(price: number, oldPrice?: number | null): number | null {
  if (oldPrice == null || !Number.isFinite(oldPrice) || !Number.isFinite(price)) return null;
  return price > 0 && oldPrice > price ? oldPrice : null;
}

export const hasValidOffer = (p: Product) => validOldPrice(p.price, p.oldPrice) != null;

const discountRatio = (p: Product) => {
  const old = validOldPrice(p.price, p.oldPrice);
  return old ? 1 - p.price / old : 0;
};

/** Identidade p/ não repetir entre seções: SKU quando existe, senão o ID. */
const skuKey = (p: Product) => (p.sku?.trim() ? `sku:${p.sku.trim().toLowerCase()}` : `id:${p.id}`);

const updatedAtMs = (p: Product) => {
  const t = p.updatedAt ? Date.parse(p.updatedAt) : NaN;
  return Number.isFinite(t) ? t : 0;
};

/**
 * Monta as seções a partir dos destaques já carregados na raiz
 * (ofertas + mais vendidos reais; sem consulta nova e sem percorrer
 * categorias). Ordem de preenchimento: ofertas → destaques → novidades,
 * cada produto/SKU entra em uma única seção.
 */
export function buildHomeSections(products: Product[]): HomeSections {
  const pool = products.filter(isSearchable);
  const used = new Set<string>();
  const take = (sorted: Product[]) => {
    const out: Product[] = [];
    for (const p of sorted) {
      if (out.length >= HOME_SECTION_LIMIT) break;
      const key = skuKey(p);
      if (used.has(key)) continue;
      used.add(key);
      out.push(p);
    }
    return out;
  };

  const offers = take(
    pool
      .filter(hasValidOffer)
      .sort((a, b) => discountRatio(b) - discountRatio(a) || a.id.localeCompare(b.id)),
  );
  // Destaques: popularidade real primeiro; sem dado de vendas, mantém a
  // ordem recebida da raiz (ofertas/mais vendidos), sem inventar ranking.
  const highlights = take(
    [...pool].sort(
      (a, b) => (b.popularity ?? 0) - (a.popularity ?? 0) || pool.indexOf(a) - pool.indexOf(b),
    ),
  );
  // Novidades: atualização mais recente primeiro entre os que sobraram.
  const news = take(
    [...pool].sort((a, b) => updatedAtMs(b) - updatedAtMs(a) || pool.indexOf(a) - pool.indexOf(b)),
  );
  return { offers, highlights, news };
}
