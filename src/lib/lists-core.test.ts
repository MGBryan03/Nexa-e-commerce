import { describe, expect, it } from "vitest";
import type { Product } from "@/data/products";
import {
  addableItems,
  addInputsToItems,
  duplicateListName,
  estimateList,
  favoritePriceChange,
  itemAvailability,
  mergeFavorites,
  mergeListItems,
  mergeListsState,
  normalizeItemInput,
  parseListsState,
  serializeListsState,
  substitutesFor,
  unavailableItems,
  type FavoriteEntry,
  type ListsState,
  type ShoppingList,
  type ShoppingListItem,
} from "./lists-core";

const product = (over: Partial<Product> & { id: string }): Product => ({
  name: `Produto ${over.id}`,
  brand: "Marca",
  price: 10,
  unit: "un",
  category: "mercearia",
  emoji: "🛒",
  stock: 10,
  ...over,
});

const item = (over: Partial<ShoppingListItem> = {}): ShoppingListItem => ({
  id: over.clientKey ?? "i1",
  listId: "l1",
  productId: "p1",
  manualName: null,
  quantity: 1,
  note: null,
  completed: false,
  clientKey: "i1",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

const list = (over: Partial<ShoppingList> = {}): ShoppingList => ({
  id: over.clientKey ?? "l1",
  name: "Mercado",
  archivedAt: null,
  shareEnabled: false,
  clientKey: "l1",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  items: [],
  ...over,
});

const favorite = (over: Partial<FavoriteEntry> = {}): FavoriteEntry => ({
  productId: "p1",
  notifyBackInStock: false,
  notifyPriceDrop: false,
  priceAtFavorite: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

describe("favoritos: merge é união com consentimento OR", () => {
  it("junta os dois lados sem duplicar e preserva consentimento e preço antigo", () => {
    const remote = [
      favorite({ productId: "a", priceAtFavorite: 12, createdAt: "2026-01-02T00:00:00.000Z" }),
    ];
    const local = [
      favorite({
        productId: "a",
        notifyPriceDrop: true,
        priceAtFavorite: 10,
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
      favorite({ productId: "b", notifyBackInStock: true }),
    ];
    const merged = mergeFavorites(remote, local);
    expect(merged.map((f) => f.productId)).toEqual(["a", "b"]);
    expect(merged[0]).toMatchObject({
      notifyPriceDrop: true,
      priceAtFavorite: 10,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    // Idempotente: mesclar de novo não muda nada.
    expect(mergeFavorites(merged, local)).toEqual(merged);
  });

  it("variação de preço desde o favorito; sem referência é null", () => {
    expect(favoritePriceChange(favorite({ priceAtFavorite: 10 }), 8.5)).toEqual({
      difference: -1.5,
      dropped: true,
    });
    expect(favoritePriceChange(favorite({ priceAtFavorite: 10 }), 10)).toEqual({
      difference: 0,
      dropped: false,
    });
    expect(favoritePriceChange(favorite(), 8)).toBeNull();
    expect(favoritePriceChange(favorite({ priceAtFavorite: 10 }), undefined)).toBeNull();
  });
});

describe("listas: merge visitante -> conta", () => {
  it("casa por clientKey, quantidade é o maior valor (nunca soma) e é idempotente", () => {
    const remote: ListsState = {
      favorites: [],
      lists: [list({ items: [item({ quantity: 2 })] })],
    };
    const local: ListsState = {
      favorites: [],
      lists: [
        list({
          name: "Nome do visitante",
          items: [
            item({ quantity: 5 }),
            item({ id: "i2", clientKey: "i2", productId: null, manualName: "Vela" }),
          ],
        }),
        list({ id: "l2", clientKey: "l2", name: "Churrasco" }),
      ],
    };
    const merged = mergeListsState(remote, local);
    expect(merged.lists).toHaveLength(2);
    expect(merged.lists[0]!.name).toBe("Mercado"); // nome da conta vence
    expect(merged.lists[0]!.items).toHaveLength(2);
    expect(merged.lists[0]!.items[0]!.quantity).toBe(5);
    expect(mergeListsState(merged, local)).toEqual(merged);
  });

  it("mesmo produto com clientKeys diferentes vira um item só", () => {
    const merged = mergeListItems(
      [item({ id: "db", clientKey: "db-key", quantity: 3, completed: true })],
      [item({ id: "guest", clientKey: "guest-key", quantity: 3, completed: false })],
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ clientKey: "db-key", quantity: 3, completed: false });
  });

  it("nome manual casa ignorando acento/caixa/espaço", () => {
    const merged = mergeListItems(
      [item({ productId: null, manualName: "Pão de forma" })],
      [item({ id: "x", clientKey: "x", productId: null, manualName: "  pao   de forma " })],
    );
    expect(merged).toHaveLength(1);
  });

  it("adicionar item existente mantém a maior quantidade, sem duplicar", () => {
    const existing = [item({ quantity: 2 })];
    const out = addInputsToItems(
      existing,
      [
        normalizeItemInput({ productId: "p1", quantity: 4 })!,
        normalizeItemInput({ manualName: "Gelo", quantity: 1 })!,
      ],
      (input) =>
        item({
          id: "novo",
          clientKey: "novo",
          productId: input.productId,
          manualName: input.manualName,
          quantity: input.quantity,
        }),
    );
    expect(out).toHaveLength(2);
    expect(out[0]!.quantity).toBe(4);
  });
});

describe("item: produto XOR manual", () => {
  it("rejeita vazio, produto vence manual, limpa e limita textos", () => {
    expect(normalizeItemInput({})).toBeNull();
    expect(normalizeItemInput({ manualName: "   " })).toBeNull();
    expect(normalizeItemInput({ productId: "p1", manualName: "Arroz" })).toMatchObject({
      productId: "p1",
      manualName: null,
    });
    expect(normalizeItemInput({ manualName: "  Arroz   integral ", quantity: 0 })).toMatchObject({
      productId: null,
      manualName: "Arroz integral",
      quantity: 1,
    });
    expect(normalizeItemInput({ productId: "p1", quantity: 5000 })!.quantity).toBe(999);
  });

  it("nome da cópia respeita o limite", () => {
    expect(duplicateListName("Mercado")).toBe("Mercado (cópia)");
    expect(duplicateListName("x".repeat(80)).length).toBeLessThanOrEqual(80);
  });
});

describe("catálogo: estimativa, indisponíveis, adicionáveis, substitutos", () => {
  const catalog = [
    product({ id: "p1", price: 10.5, stock: 3 }),
    product({ id: "p2", price: 4, stock: 0 }),
    product({ id: "p3", price: 7, status: "inactive" }),
    product({ id: "p4", name: "Arroz tipo 1", price: 11, stock: 5 }),
  ];
  const byId = (id: string) => catalog.find((p) => p.id === id);
  const items = [
    item({ quantity: 2 }),
    item({ id: "i2", clientKey: "i2", productId: "p2", completed: true }),
    item({ id: "i3", clientKey: "i3", productId: "sumiu" }),
    item({ id: "i4", clientKey: "i4", productId: null, manualName: "Vela" }),
  ];

  it("estimativa usa preço atual; manual e fora do catálogo ficam fora e contados", () => {
    expect(estimateList(items, byId)).toEqual({
      total: 25, // 2×10,50 + 1×4,00 (esgotado com preço entra: é estimativa)
      pendingTotal: 21, // concluído fora do pendente
      pricedCount: 2,
      manualCount: 1,
      unavailableCount: 1,
    });
  });

  it("disponibilidade distingue esgotado, inativo, fora do catálogo e manual", () => {
    expect(itemAvailability(item(), byId)).toBe("ok");
    expect(itemAvailability(item({ productId: "p2" }), byId)).toBe("sold_out");
    expect(itemAvailability(item({ productId: "p3" }), byId)).toBe("inactive");
    expect(itemAvailability(item({ productId: "sumiu" }), byId)).toBe("not_in_catalog");
    expect(itemAvailability(item({ productId: null, manualName: "Vela" }), byId)).toBe("manual");
    expect(unavailableItems(items, byId).map((u) => u.reason)).toEqual([
      "sold_out",
      "not_in_catalog",
    ]);
  });

  it("adicionável limita ao estoque conhecido e separa o resto", () => {
    const { addable, skipped } = addableItems(
      [
        item({ quantity: 9 }), // estoque 3
        item({ id: "i2", clientKey: "i2", productId: "p2" }), // esgotado
        item({ id: "i4", clientKey: "i4", productId: null, manualName: "Vela" }),
        item({ id: "i5", clientKey: "i5", productId: "p4", completed: true }),
      ],
      byId,
    );
    expect(addable).toEqual([{ productId: "p1", quantity: 3 }]);
    expect(skipped.map((i) => i.id)).toEqual(["i2", "i4", "i5"]);
  });

  it("substituto só da mesma categoria/marca e disponível; manual/sem catálogo = nenhum", () => {
    const soldOut = product({ id: "p2", price: 4, stock: 0 });
    const subs = substitutesFor(item({ productId: "p2" }), [...catalog, soldOut]);
    expect(subs.length).toBeGreaterThan(0);
    expect(subs.every((s) => s.product.stock !== 0 && s.product.id !== "p2")).toBe(true);
    expect(substitutesFor(item({ productId: null, manualName: "Vela" }), catalog)).toEqual([]);
    expect(substitutesFor(item({ productId: "sumiu" }), catalog)).toEqual([]);
  });
});

describe("estado do visitante: serialização tolerante", () => {
  it("round-trip preserva favoritos e listas; lixo vira estado vazio", () => {
    const state: ListsState = {
      favorites: [favorite({ notifyPriceDrop: true, priceAtFavorite: 9.9 })],
      lists: [
        list({
          items: [item(), item({ id: "m", clientKey: "m", productId: null, manualName: "Gelo" })],
        }),
      ],
    };
    expect(parseListsState(serializeListsState(state))).toEqual(state);
    expect(parseListsState(null)).toEqual({ favorites: [], lists: [] });
    expect(parseListsState("não é json")).toEqual({ favorites: [], lists: [] });
    expect(parseListsState('{"favorites":[{}],"lists":[{"name":""}]}')).toEqual({
      favorites: [],
      lists: [],
    });
  });

  it("item salvo com produto e manual ao mesmo tempo é normalizado p/ produto", () => {
    const raw = JSON.stringify({
      favorites: [],
      lists: [
        {
          id: "l1",
          clientKey: "l1",
          name: "Mercado",
          items: [{ id: "i1", clientKey: "i1", productId: "p1", manualName: "Arroz", quantity: 2 }],
        },
      ],
    });
    const parsed = parseListsState(raw);
    expect(parsed.lists[0]!.items[0]).toMatchObject({ productId: "p1", manualName: null });
    expect(parsed.lists[0]!.shareEnabled).toBe(false);
  });
});
