import { describe, expect, it } from "vitest";
import type { Product } from "@/data/products";
import type { Recipe } from "@/data/recipes";
import { buildRecipeLines, linesTotal, recommendProducts, similarRecipes } from "./recipe-core";

const p = (id: string, price: number, stock: number | null = null): Product => ({
  id,
  name: `P${id}`,
  brand: "",
  price,
  unit: "un",
  category: "mercearia",
  emoji: "🛒",
  stock,
});

const recipe = (over: Partial<Recipe> = {}): Recipe => ({
  slug: "r",
  name: "R",
  description: "",
  emoji: "",
  category: "Doces",
  minutes: 30,
  difficulty: "Fácil",
  servings: 4,
  ingredients: [
    { name: "Farinha", amount: 600, unit: "g", productId: "1", packAmount: 1000 },
    { name: "Farinha extra", amount: 600, unit: "g", productId: "1", packAmount: 1000 },
    { name: "Ovos", amount: 3, unit: "un", productId: "2", packAmount: 12 },
    { name: "Fermento", amount: 1, unit: "colher" },
    { name: "Açúcar", amount: 200, unit: "g", productId: "9", packAmount: 1000 },
  ],
  steps: [],
  related: ["2", "3", "4", "5"],
  ...over,
});

describe("lista de compras da receita", () => {
  const catalog = new Map([
    ["1", p("1", 5)],
    ["2", p("2", 12, 0)],
  ]);
  const byId = (id: string) => catalog.get(id);

  it("soma o mesmo produto e arredonda para embalagens inteiras", () => {
    const farinha = buildRecipeLines(recipe(), 4, byId).find((l) => l.product?.id === "1")!;
    expect(farinha.needed).toBe("1.200 g");
    expect(farinha.packs).toBe(2);
    expect(farinha.total).toBe(10);
  });

  it("marca esgotado, fora do catálogo e não vendido", () => {
    const status = Object.fromEntries(
      buildRecipeLines(recipe(), 4, byId).map((l) => [l.name, l.status]),
    );
    expect(status["Ovos"]).toBe("soldout");
    expect(status["Açúcar"]).toBe("unavailable");
    expect(status["Fermento"]).toBe("not-sold");
  });

  it("usa o preço atual do catálogo e ignora indisponíveis no total", () => {
    catalog.set("1", p("1", 7));
    expect(linesTotal(buildRecipeLines(recipe(), 4, byId))).toBe(14);
  });

  it("limita as embalagens ao estoque", () => {
    catalog.set("1", p("1", 5, 1));
    const l = buildRecipeLines(recipe(), 4, byId).find((x) => x.product?.id === "1")!;
    expect(l.packs).toBe(1);
    expect(l.status).toBe("limited");
  });
});

describe("recomendações", () => {
  it("só sugere relacionados disponíveis que não são ingredientes, no máximo 4", () => {
    const cat = new Map(["3", "4", "5"].map((id) => [id, p(id, 1)] as const));
    cat.set("4", p("4", 1, 0));
    const ids = recommendProducts(recipe(), (id) => cat.get(id)).map((x) => x.id);
    expect(ids).toEqual(["3", "5"]);
  });

  it("receitas parecidas exigem ingrediente em comum", () => {
    const base = recipe();
    const sameCategoryOnly = recipe({ slug: "a", ingredients: [] });
    const sharesIngredient = recipe({ slug: "b", category: "Lanches" });
    expect(
      similarRecipes(base, [base, sameCategoryOnly, sharesIngredient]).map((r) => r.slug),
    ).toEqual(["b"]);
  });
});
