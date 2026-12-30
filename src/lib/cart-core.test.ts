import { describe, expect, it } from "vitest";
import type { Product } from "@/data/products";
import {
  canContinueSavedCart,
  cartSavings,
  cartTotals,
  isUndoRemoveAvailable,
  mergeCarts,
  parseSavedCart,
  parseStoredCart,
  reconcile,
  cartLineKey,
  removeCartLines,
  removeOrderedCartLines,
  restoreRemovedCart,
  serializeCart,
  serializeSavedCart,
  suggestSubstitutions,
} from "./cart-core";

const p = (id: string, price: number, stock: number | null = null): Product => ({
  id,
  name: `P${id}`,
  brand: "B",
  price,
  unit: "un",
  category: "c",
  emoji: "x",
  stock,
});
const catalog = new Map([
  ["1", p("1", 10)],
  ["2", p("2", 5, 0)],
  ["3", p("3", 4, 2)],
]);
const byId = (id: string) => catalog.get(id);

describe("carrinho salvo", () => {
  it("JSON inválido vira carrinho vazio", () => {
    expect(parseStoredCart("{oops")).toEqual([]);
    expect(parseStoredCart('"texto"')).toEqual([]);
  });
  it("lê o formato antigo (produto inteiro)", () => {
    const old = JSON.stringify([{ product: { id: "1", price: 9 }, qty: 2 }]);
    expect(parseStoredCart(old)).toEqual([{ id: "1", qty: 2, seenPrice: 9 }]);
  });
  it("descarta quantidades inválidas e repete o formato novo", () => {
    const lines = parseStoredCart(
      JSON.stringify([
        { id: "1", qty: 0 },
        { id: "3", qty: 1 },
      ]),
    );
    expect(parseStoredCart(serializeCart(lines))).toEqual([{ id: "3", qty: 1 }]);
  });
});

describe("conferência com o catálogo", () => {
  it("usa o preço atual, não o salvo, e avisa a mudança", () => {
    const r = reconcile([{ id: "1", qty: 2, seenPrice: 8 }], byId);
    expect(r.subtotal).toBe(20);
    expect(r.notices).toContainEqual({ kind: "price", id: "1", name: "P1", from: 8, to: 10 });
  });
  it("esgotado fica fora do subtotal", () => {
    const r = reconcile(
      [
        { id: "2", qty: 1 },
        { id: "1", qty: 1 },
      ],
      byId,
    );
    expect(r.subtotal).toBe(10);
    expect(r.unavailable.map((i) => i.product.id)).toEqual(["2"]);
  });
  it("limita ao estoque e remove produto que saiu do catálogo", () => {
    const r = reconcile(
      [
        { id: "3", qty: 5 },
        { id: "99", qty: 1 },
      ],
      byId,
    );
    expect(r.items[0]?.qty).toBe(2);
    expect(r.kept.map((l) => l.id)).toEqual(["3"]);
  });
});

describe("mescla visitante + conta", () => {
  it("mesmo produto fica com a maior quantidade, sem duplicar", () => {
    const m = mergeCarts(
      [
        { id: "1", qty: 2 },
        { id: "3", qty: 1 },
      ],
      [{ id: "1", qty: 3 }],
    );
    expect(m).toHaveLength(2);
    expect(m.find((l) => l.id === "1")?.qty).toBe(3);
  });
});

describe("variações e venda por peso (Fase 17)", () => {
  const queijo: Product = {
    ...p("10", 40),
    unit: "kg",
    saleMode: "weight",
    pricePerKg: 40,
    weightStepGrams: 100,
    defaultGrams: 500,
    variants: [
      { id: "10-fatiado", name: "Fatiado", price: 44, stock: 3 },
      { id: "10-peca", name: "Peça", price: 38, stock: 0 },
    ],
  };
  const cafe: Product = {
    ...p("11", 20),
    variants: [
      { id: "11-250", name: "250 g", price: 14 },
      { id: "11-500", name: "500 g", price: 25, stock: 2 },
    ],
  };
  const byId17 = (id: string) => ({ "10": queijo, "11": cafe })[id];

  it("linha antiga (sem variação/modo) continua válida", () => {
    const lines = parseStoredCart(JSON.stringify({ v: 2, lines: [{ id: "11", qty: 2 }] }));
    expect(lines).toEqual([{ id: "11", qty: 2 }]);
    expect(reconcile(lines, byId17).subtotal).toBe(40);
  });

  it("lê e regrava variantId/saleMode; qty do peso é nº de incrementos", () => {
    const lines = parseStoredCart(
      JSON.stringify([{ id: "10", qty: 5, variantId: "10-fatiado", saleMode: "weight" }]),
    );
    expect(lines).toEqual([{ id: "10", qty: 5, variantId: "10-fatiado", saleMode: "weight" }]);
    expect(parseStoredCart(serializeCart(lines))).toEqual(lines);
  });

  it("peso: subtotal estimado por kg, gramas estimadas e count = 1 item", () => {
    const r = reconcile(
      [
        { id: "10", qty: 5, saleMode: "weight" }, // 5 × 100 g = 500 g a R$ 40/kg
        { id: "11", qty: 2, variantId: "11-250" },
      ],
      byId17,
    );
    expect(r.items[0]?.estimatedGrams).toBe(500);
    expect(r.items[0]?.lineTotal).toBe(20);
    expect(r.subtotal).toBe(20 + 28);
    expect(r.count).toBe(1 + 2);
  });

  it("variações do mesmo produto são linhas distintas com preço próprio", () => {
    const r = reconcile(
      [
        { id: "11", qty: 1, variantId: "11-250" },
        { id: "11", qty: 5, variantId: "11-500" },
      ],
      byId17,
    );
    expect(r.items).toHaveLength(2);
    expect(r.items[1]?.qty).toBe(2); // limitado ao estoque da variação
    expect(r.subtotal).toBe(14 + 50);
    expect(r.notices.some((n) => n.kind === "capped" && n.variantId === "11-500")).toBe(true);
  });

  it("variação esgotada ou removida fica fora do subtotal", () => {
    const r = reconcile(
      [
        { id: "10", qty: 2, variantId: "10-peca", saleMode: "weight" },
        { id: "11", qty: 1, variantId: "11-sumiu" },
      ],
      byId17,
    );
    expect(r.items).toHaveLength(0);
    expect(r.unavailable).toHaveLength(2);
    expect(r.subtotal).toBe(0);
  });

  it("mescla mantém linhas de variações diferentes", () => {
    const m = mergeCarts(
      [{ id: "11", qty: 1, variantId: "11-250" }],
      [
        { id: "11", qty: 3, variantId: "11-250" },
        { id: "11", qty: 1, variantId: "11-500" },
      ],
    );
    expect(m).toHaveLength(2);
    expect(m.find((l) => l.variantId === "11-250")?.qty).toBe(3);
  });
});

describe("Fase 23 — desfazer remoção (undo)", () => {
  const lines = [
    { id: "1", qty: 2 },
    { id: "3", qty: 1 },
    { id: "1", qty: 1, variantId: "1-500" },
  ];
  const t0 = new Date("2026-12-29T12:00:00.000Z");

  it("remove e restaura na posição original, com a quantidade", () => {
    const { lines: after, lastRemoved } = removeCartLines(lines, (l) => l.id === "3", t0);
    expect(after.map((l) => l.id)).toEqual(["1", "1"]);
    expect(isUndoRemoveAvailable(lastRemoved, t0)).toBe(true);
    const back = restoreRemovedCart(after, lastRemoved, t0);
    expect(back.restored).toBe(true);
    expect(back.lines).toEqual(lines);
  });

  it("remover o produto apaga todas as linhas dele e o undo traz todas", () => {
    const { lines: after, lastRemoved } = removeCartLines(lines, (l) => l.id === "1", t0);
    expect(after).toEqual([{ id: "3", qty: 1 }]);
    expect(lastRemoved?.entries).toHaveLength(2);
    expect(restoreRemovedCart(after, lastRemoved, t0).lines).toEqual(lines);
  });

  it("fora da janela não restaura; nada removido não gera undo", () => {
    const { lines: after, lastRemoved } = removeCartLines(lines, (l) => l.id === "3", t0);
    const late = new Date(t0.getTime() + 60_000);
    expect(isUndoRemoveAvailable(lastRemoved, late)).toBe(false);
    expect(restoreRemovedCart(after, lastRemoved, late)).toEqual({
      lines: after,
      restored: false,
      expired: true,
    });
    expect(removeCartLines(lines, (l) => l.id === "99", t0).lastRemoved).toBeNull();
  });

  it("readicionar no meio-tempo não dobra: undo fica com a maior quantidade", () => {
    const { lastRemoved } = removeCartLines(lines, (l) => l.id === "3", t0);
    const readded = [...lines.filter((l) => l.id !== "3"), { id: "3", qty: 5 }];
    const back = restoreRemovedCart(readded, lastRemoved, t0);
    expect(back.lines.filter((l) => l.id === "3")).toEqual([{ id: "3", qty: 5 }]);
  });
});

describe("Fase 23 — economia e totais", () => {
  it("soma oldPrice real, ignora peso e oldPrice que não é desconto", () => {
    const withOld: Product = { ...p("20", 8), oldPrice: 10 };
    const byId20 = (id: string) =>
      ({ "20": withOld, "1": p("1", 10), "2": { ...p("2", 5), oldPrice: 5 } })[id];
    const r = reconcile(
      [
        { id: "20", qty: 3 },
        { id: "1", qty: 1 },
        { id: "2", qty: 2 },
      ],
      byId20,
    );
    expect(r.savings).toBe(6);
    expect(r.subtotal).toBe(24 + 10 + 10);
    expect(r.subtotalBeforeSavings).toBe(50);
    expect(cartSavings(r.items)).toBe(6);
    expect(cartTotals(r.items).savingsPercent).toBe(12);
  });

  it("esgotado não entra na economia nem no subtotal", () => {
    const out: Product = { ...p("21", 8, 0), oldPrice: 20 };
    const r = reconcile([{ id: "21", qty: 2 }], (id) => (id === "21" ? out : undefined));
    expect(r.savings).toBe(0);
    expect(r.subtotal).toBe(0);
    expect(r.unavailable).toHaveLength(1);
  });
});

describe("Fase 23 — salvar e continuar (savedAt)", () => {
  it("grava e lê savedAt; formato antigo continua sem carimbo", () => {
    const savedAt = "2026-12-29T10:00:00.000Z";
    const snap = parseSavedCart(serializeSavedCart([{ id: "1", qty: 2 }], savedAt));
    expect(snap).toEqual({ lines: [{ id: "1", qty: 2 }], savedAt, version: 2 });
    expect(parseSavedCart(JSON.stringify([{ id: "1", qty: 1 }])).savedAt).toBeNull();
    expect(parseSavedCart("{oops")).toEqual({ lines: [], savedAt: null, version: 2 });
    // savedAt lixo não derruba as linhas.
    expect(
      parseSavedCart(JSON.stringify({ v: 2, savedAt: "ontem", lines: [{ id: "1", qty: 1 }] })),
    ).toEqual({ lines: [{ id: "1", qty: 1 }], savedAt: null, version: 2 });
  });

  it("continuar exige linhas; idade máxima só quando pedida", () => {
    const snap = parseSavedCart(
      serializeSavedCart([{ id: "1", qty: 1 }], "2026-12-20T10:00:00.000Z"),
    );
    const now = new Date("2026-12-29T10:00:00.000Z");
    expect(canContinueSavedCart(snap, { now })).toBe(true);
    expect(canContinueSavedCart(snap, { now, maxAgeMs: 24 * 3_600_000 })).toBe(false);
    expect(canContinueSavedCart({ lines: [], savedAt: snap.savedAt, version: 2 })).toBe(false);
  });

  it("linha por peso guarda as gramas estimadas no salvo", () => {
    const lines = parseStoredCart(
      serializeCart([{ id: "10", qty: 5, saleMode: "weight", estimatedGrams: 500 }]),
    );
    expect(lines).toEqual([{ id: "10", qty: 5, saleMode: "weight", estimatedGrams: 500 }]);
  });
});

describe("Fase 23 — sugestões de substituição", () => {
  const target: Product = {
    ...p("30", 10, 0),
    name: "Arroz 5kg",
    brand: "Kicaldo",
    category: "mercearia",
    subcategory: "arroz",
  };
  const catalog: Product[] = [
    target,
    {
      ...p("31", 11),
      name: "Arroz Kicaldo 1kg",
      brand: "Kicaldo",
      category: "mercearia",
      subcategory: "arroz",
    },
    {
      ...p("32", 9),
      name: "Arroz Camil",
      brand: "Camil",
      category: "mercearia",
      subcategory: "arroz",
    },
    {
      ...p("33", 30),
      name: "Feijão Kicaldo",
      brand: "Kicaldo",
      category: "mercearia",
      subcategory: "feijao",
    },
    {
      ...p("34", 8, 0),
      name: "Arroz esgotado",
      brand: "Kicaldo",
      category: "mercearia",
      subcategory: "arroz",
    },
    { ...p("35", 7), name: "Detergente Kicaldo", brand: "Kicaldo", category: "limpeza" },
    { ...p("36", 6), name: "Shampoo", brand: "Outra", category: "higiene" },
    {
      ...p("37", 12),
      name: "Arroz inativo",
      brand: "Kicaldo",
      category: "mercearia",
      status: "inactive",
    },
  ];

  it("mesma categoria/marca primeiro, só disponível, ordenado", () => {
    const s = suggestSubstitutions(target, catalog);
    expect(s.map((x) => x.product.id)).toEqual(["31", "33", "32", "35"]);
    expect(s[0]?.reason).toBe("same_brand_and_category");
    expect(s.at(-1)?.reason).toBe("same_brand");
    expect(s[0]?.priceDifference).toBe(1);
  });

  it("respeita limite e exclusões (já está no carrinho)", () => {
    expect(suggestSubstitutions(target, catalog, { limit: 2 })).toHaveLength(2);
    expect(
      suggestSubstitutions(target, catalog, { excludeIds: ["31", "33"] }).map((x) => x.product.id),
    ).toEqual(["32", "35"]);
  });

  it("variação esgotada sugere outra variação do mesmo produto antes de tudo", () => {
    const cafe: Product = {
      ...p("40", 20),
      brand: "Pilão",
      category: "mercearia",
      variants: [
        { id: "40-250", name: "250 g", price: 14, stock: 0 },
        { id: "40-500", name: "500 g", price: 25, stock: 2 },
      ],
    };
    const s = suggestSubstitutions(cafe, [cafe, ...catalog], { variantId: "40-250" });
    expect(s[0]?.reason).toBe("same_product_variant");
    expect(s[0]?.variantId).toBe("40-500");
  });

  it("produto cujas variações estão todas esgotadas não é sugerido", () => {
    const semEstoque: Product = {
      ...p("41", 10),
      brand: "Kicaldo",
      category: "mercearia",
      subcategory: "arroz",
      variants: [{ id: "41-a", name: "A", price: 10, stock: 0 }],
    };
    const s = suggestSubstitutions(target, [semEstoque]);
    expect(s).toEqual([]);
  });
});

describe("Fase 23 — merge visitante/autenticado com variação e peso", () => {
  it("não colide variação/peso com a linha simples do mesmo produto", () => {
    const guest = [
      { id: "11", qty: 1, variantId: "11-250", seenPrice: 14 },
      { id: "10", qty: 5, saleMode: "weight" as const, estimatedGrams: 500 },
    ];
    const account = [
      { id: "11", qty: 2 },
      { id: "10", qty: 3, saleMode: "weight" as const, estimatedGrams: 300 },
    ];
    const m = mergeCarts(guest, account);
    expect(m).toHaveLength(3);
    expect(m.find((l) => l.id === "11" && !l.variantId)?.qty).toBe(2);
    expect(m.find((l) => l.variantId === "11-250")?.qty).toBe(1);
    // Peso: maior quantidade vence, sem somar os dois aparelhos.
    expect(m.find((l) => l.saleMode === "weight")?.qty).toBe(5);
  });
});

describe("removeOrderedCartLines (pós-pedido seletivo)", () => {
  it("remove só as linhas pedidas e mantém indisponível/outras", () => {
    const lines = [
      { id: "1", qty: 2 },
      { id: "2", qty: 1 },
      { id: "3", qty: 1, variantId: "v1" },
    ];
    const kept = removeOrderedCartLines(lines, [
      cartLineKey({ id: "1" }),
      cartLineKey({ id: "3", variantId: "v1" }),
    ]);
    expect(kept).toEqual([{ id: "2", qty: 1 }]);
    expect(removeOrderedCartLines(lines, [])).toBe(lines);
  });
});
