import { describe, expect, it } from "vitest";
import {
  bulkEditProductsSchema,
  duplicateProductSchema,
  parseOrThrow,
  saveProductSchema,
  saveVariantSchema,
  storeSettingsSchema,
} from "./admin-schemas";

const product = {
  id: "999",
  name: "Banana Prata",
  brand: "Hortifruti",
  category_slug: "hortifruti",
  price: 8.99,
  old_price: null,
  unit: "kg",
  emoji: "🍌",
  image_url: "",
  stock: null,
  active: true,
  featured: false,
};

const weightProduct = {
  ...product,
  sale_mode: "weight",
  price_per_kg: 8.99,
  min_increment_grams: 100,
  default_grams: 500,
  weight_tolerance_percent: 0,
};

describe("schemas Fase 17 do painel", () => {
  it("aceita produto por peso completo e descarta campos extras", () => {
    const out = parseOrThrow(saveProductSchema, {
      isNew: true,
      product: { ...weightProduct, cost_price: 1, created_at: "2000-01-01" },
    });
    expect(out.product.sale_mode).toBe("weight");
    expect(Object.keys(out.product)).not.toContain("cost_price");
    expect(Object.keys(out.product)).not.toContain("created_at");
  });

  it("recusa produto por peso sem preço/kg ou com peso padrão fora do incremento", () => {
    expect(() =>
      parseOrThrow(saveProductSchema, {
        isNew: true,
        product: { ...weightProduct, price_per_kg: null },
      }),
    ).toThrow(/preço por kg/);
    expect(() =>
      parseOrThrow(saveProductSchema, {
        isNew: true,
        product: { ...weightProduct, default_grams: 550 },
      }),
    ).toThrow(/múltiplo/);
  });

  it("peso/volume exigem valor e unidade juntos", () => {
    expect(() =>
      parseOrThrow(saveProductSchema, {
        isNew: true,
        product: { ...product, weight_value: 500 },
      }),
    ).toThrow(/peso e unidade/);
    const out = parseOrThrow(saveProductSchema, {
      isNew: true,
      product: {
        ...product,
        weight_value: 0.5,
        weight_unit: "kg",
        volume_value: 1,
        volume_unit: "l",
      },
    });
    expect(out.product.weight_unit).toBe("kg");
  });

  it("variação: preço 'de' maior, EAN válido, sem custo", () => {
    const variant = {
      id: "999-500g",
      product_id: "999",
      name: "Pacote 500 g",
      price: 4.5,
      old_price: 5.5,
      stock: 10,
      sku: "BAN-500",
      ean: "7891234567890",
    };
    const out = parseOrThrow(saveVariantSchema, { isNew: true, variant: { ...variant, cost: 1 } });
    expect(out.variant.name).toBe("Pacote 500 g");
    expect(Object.keys(out.variant)).not.toContain("cost");
    expect(() =>
      parseOrThrow(saveVariantSchema, { isNew: true, variant: { ...variant, old_price: 4 } }),
    ).toThrow(/preço 'de' da variação/);
    expect(() =>
      parseOrThrow(saveVariantSchema, { isNew: true, variant: { ...variant, ean: "123" } }),
    ).toThrow(/EAN/);
  });

  it("variações embutidas no save do produto são validadas", () => {
    const out = parseOrThrow(saveProductSchema, {
      isNew: false,
      product,
      variants: [{ id: "999-un", product_id: "999", name: "Unidade", price: 8.99 }],
    });
    expect(out.variants).toHaveLength(1);
    expect(() =>
      parseOrThrow(saveProductSchema, {
        isNew: false,
        product,
        variants: [{ id: "x", product_id: "999", name: "X", price: 0 }],
      }),
    ).toThrow();
  });

  it("duplicar exige código novo diferente do original", () => {
    expect(parseOrThrow(duplicateProductSchema, { source_id: "1", new_id: "2" }).new_id).toBe("2");
    expect(() => parseOrThrow(duplicateProductSchema, { source_id: "1", new_id: "1" })).toThrow(
      /diferente/,
    );
  });

  it("bulk edit exige ao menos um campo seguro e limita o ajuste de preço", () => {
    expect(parseOrThrow(bulkEditProductsSchema, { ids: ["1"], status: "inactive" }).status).toBe(
      "inactive",
    );
    expect(
      parseOrThrow(bulkEditProductsSchema, { ids: ["1", "2"], price_adjust_percent: -10 })
        .price_adjust_percent,
    ).toBe(-10);
    expect(() => parseOrThrow(bulkEditProductsSchema, { ids: ["1"] })).toThrow(/ao menos um campo/);
    expect(() =>
      parseOrThrow(bulkEditProductsSchema, { ids: ["1"], price_adjust_percent: -95 }),
    ).toThrow();
    expect(() => parseOrThrow(bulkEditProductsSchema, { ids: [], status: "active" })).toThrow();
  });

  it("store settings valida slug, cor, WhatsApp e e-mail", () => {
    const store = {
      slug: "nexxa-ecommerce",
      name: "Nexxa e-commerce",
      primary_color: "#7c3aed",
      contact_whatsapp: "5511971714178",
      contact_email: "loja@exemplo.com.br",
      logo_url: "https://exemplo.com/logo.png",
      active: true,
    };
    expect(parseOrThrow(storeSettingsSchema, store).slug).toBe("nexxa-ecommerce");
    expect(() => parseOrThrow(storeSettingsSchema, { ...store, slug: "Loja A" })).toThrow(/Slug/);
    expect(() => parseOrThrow(storeSettingsSchema, { ...store, primary_color: "roxo" })).toThrow(
      /#RRGGBB/,
    );
    expect(() =>
      parseOrThrow(storeSettingsSchema, { ...store, contact_whatsapp: "(11) 97171-4178" }),
    ).toThrow(/WhatsApp/);
    expect(parseOrThrow(storeSettingsSchema, { ...store, logo_url: "" }).logo_url).toBeNull();
  });
});
