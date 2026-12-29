import { describe, expect, it } from "vitest";
import {
  listOrdersSchema,
  parseOrThrow,
  saveCategorySchema,
  saveProductSchema,
  updateOrderSchema,
} from "./admin-schemas";

const product = {
  id: "999",
  name: "Arroz Teste 5kg",
  brand: "Marca",
  category_slug: "mercearia",
  price: 20,
  old_price: null,
  unit: "pct",
  emoji: "🍚",
  image_url: "",
  stock: 10,
  active: true,
  featured: false,
};

describe("validação do painel administrativo", () => {
  it("descarta campos que o painel não pode gravar", () => {
    const out = parseOrThrow(saveProductSchema, {
      isNew: true,
      product: { ...product, created_at: "2000-01-01", vegan: true },
    });
    expect(Object.keys(out.product)).not.toContain("created_at");
    expect(Object.keys(out.product)).not.toContain("vegan");
    const cat = parseOrThrow(saveCategorySchema, {
      slug: "pet",
      name: "Pet",
      emoji: "🐶",
      sort_order: 3,
      isNew: false,
      created_at: "2000-01-01",
    });
    expect(Object.keys(cat)).not.toContain("created_at");
  });

  it("recusa preço zero, promoção menor que o preço e estoque negativo", () => {
    expect(() =>
      parseOrThrow(saveProductSchema, { isNew: true, product: { ...product, price: 0 } }),
    ).toThrow();
    expect(() =>
      parseOrThrow(saveProductSchema, { isNew: true, product: { ...product, old_price: 15 } }),
    ).toThrow("O preço 'de' deve ser maior que o preço atual.");
    expect(() =>
      parseOrThrow(saveProductSchema, { isNew: true, product: { ...product, stock: -1 } }),
    ).toThrow();
  });

  it("aceita só as unidades kg, un e pct e fotos https", () => {
    expect(() =>
      parseOrThrow(saveProductSchema, { isNew: true, product: { ...product, unit: "1 kg" } }),
    ).toThrow();
    expect(() =>
      parseOrThrow(saveProductSchema, {
        isNew: true,
        product: { ...product, image_url: "http://x.com/a.jpg" },
      }),
    ).toThrow();
    expect(parseOrThrow(saveProductSchema, { isNew: true, product }).product.image_url).toBeNull();
  });

  it("aceita só status de pedido conhecidos e ID válido", () => {
    const id = "6f1c1a3e-9a52-4a8e-9a43-1e7f1f0c2b11";
    expect(() => parseOrThrow(updateOrderSchema, { id, status: "paid" })).toThrow();
    expect(() => parseOrThrow(updateOrderSchema, { id: "1; drop", status: "confirmed" })).toThrow();
    expect(parseOrThrow(updateOrderSchema, { id, status: "confirmed" }).status).toBe("confirmed");
    expect(() => parseOrThrow(listOrdersSchema, { status: "", from: "ontem" })).toThrow();
  });
});
