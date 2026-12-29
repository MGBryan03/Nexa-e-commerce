import { isAvailable, type Product } from "@/data/products";
import { formatAmount, packsNeeded, scaleAmount, type Recipe } from "@/data/recipes";

/** Situação de um ingrediente em relação ao catálogo atual. */
export type IngredientStatus =
  | "ok" // à venda, com estoque suficiente
  | "limited" // à venda, mas o estoque não cobre todas as embalagens
  | "soldout" // produto existe, mas está esgotado
  | "unavailable" // produto vinculado não está no catálogo ativo
  | "not-sold"; // a loja não vende este ingrediente

export type RecipeLine = {
  /** ID do produto, ou nome do ingrediente quando não há produto. */
  key: string;
  name: string;
  /** Quantidade usada na receita, já ajustada às porções. */
  needed: string;
  product?: Product;
  /** Embalagens a levar (respeita o estoque). */
  packs: number;
  status: IngredientStatus;
  /** Preço atual do catálogo × embalagens. */
  total: number;
};

export const canBuy = (l: RecipeLine) => l.status === "ok" || l.status === "limited";

/**
 * Monta a lista de compras da receita para `servings` porções, com preço e estoque atuais.
 * Ingredientes que usam o mesmo produto são somados numa única linha.
 */
export function buildRecipeLines(
  recipe: Recipe,
  servings: number,
  byId: (id: string) => Product | undefined,
): RecipeLine[] {
  const grouped = new Map<
    string,
    { name: string; amount: number; unit: string; pack: number; productId: string | undefined }
  >();
  for (const i of recipe.ingredients) {
    const amount = scaleAmount(i.amount, recipe.servings, servings);
    // Mesmo produto na mesma unidade = uma linha só (ex.: tomate em duas etapas).
    const key = `${i.productId ?? `ing:${i.name}`}|${i.unit}`;
    const cur = grouped.get(key);
    if (cur) cur.amount += amount;
    else
      grouped.set(key, {
        name: i.name,
        amount,
        unit: i.unit,
        pack: i.packAmount ?? 1,
        productId: i.productId,
      });
  }

  return [...grouped.entries()].map(([key, g]) => {
    const needed = `${formatAmount(g.amount)} ${g.unit}`;
    if (!g.productId) return { key, name: g.name, needed, packs: 0, status: "not-sold", total: 0 };
    const product = byId(g.productId);
    if (!product) return { key, name: g.name, needed, packs: 0, status: "unavailable", total: 0 };
    if (!isAvailable(product))
      return { key, name: g.name, needed, product, packs: 0, status: "soldout", total: 0 };
    const want = packsNeeded(g.amount, g.pack);
    const packs = product.stock == null ? want : Math.min(want, product.stock);
    return {
      key,
      name: g.name,
      needed,
      product,
      packs,
      status: packs < want ? "limited" : "ok",
      total: Math.round(packs * product.price * 100) / 100,
    };
  });
}

/** Soma o custo das linhas compráveis (preço atual do catálogo). */
export const linesTotal = (lines: RecipeLine[]) =>
  Math.round(lines.filter(canBuy).reduce((s, l) => s + l.total, 0) * 100) / 100;

/**
 * Produtos que combinam com a receita: só os indicados para ela, disponíveis,
 * que ainda não estão entre os ingredientes. Limitado para não poluir a página.
 */
export function recommendProducts(
  recipe: Recipe,
  byId: (id: string) => Product | undefined,
  max = 4,
): Product[] {
  const ingredientIds = new Set(recipe.ingredients.map((i) => i.productId).filter(Boolean));
  const out: Product[] = [];
  for (const id of recipe.related) {
    if (ingredientIds.has(id) || out.some((p) => p.id === id)) continue;
    const p = byId(id);
    if (p && isAvailable(p)) out.push(p);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Outras receitas parecidas: pontua por ingredientes em comum (2 pontos cada)
 * e mesma categoria (1 ponto). Só sugere quando há alguma relação real.
 */
export function similarRecipes(recipe: Recipe, all: Recipe[], max = 3): Recipe[] {
  const mine = new Set(recipe.ingredients.map((i) => i.productId).filter(Boolean));
  return all
    .filter((r) => r.slug !== recipe.slug)
    .map((r) => {
      const shared = new Set(
        r.ingredients.map((i) => i.productId).filter((id) => id && mine.has(id)),
      ).size;
      return { r, score: shared * 2 + (r.category === recipe.category ? 1 : 0) };
    })
    .filter((x) => x.score >= 2)
    .sort((a, b) => b.score - a.score || a.r.minutes - b.r.minutes)
    .slice(0, max)
    .map((x) => x.r);
}
