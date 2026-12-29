import { describe, expect, it } from "vitest";
import { mapCatalogProduct, mapStoreBranding, mapVariant } from "./catalog-map";

const row = {
  id: "10",
  name: "Banana Prata",
  brand: "Hortifruti",
  category_slug: "hortifruti",
  category_name: "Hortifruti",
  price: 8.99,
  old_price: null,
  unit: "kg",
  emoji: "🍌",
  image_url: null,
  stock: null,
  store_id: "6f1c1a3e-9a52-4a8e-9a43-1e7f1f0c2b11",
  sku: "BAN-001",
  ean: "7891234567890",
  external_id: "EXT-10",
  sale_mode: "weight",
  price_per_kg: 8.99,
  min_increment_grams: 100,
  default_grams: 500,
  weight_tolerance_percent: 0,
  weight_value: 0.5,
  weight_unit: "kg",
  volume_value: 1,
  volume_unit: "l",
};

describe("mapeamento do catálogo Fase 17", () => {
  it("expõe peso/variação/loja nos nomes do backend e nos da UI", () => {
    const variant = mapVariant({
      id: "10-500g",
      product_id: "10",
      name: "Pacote 500 g",
      price: 4.5,
      old_price: 5.5,
      stock: 7,
      min_stock: 2,
      sku: "BAN-500",
      ean: null,
      packaging: "pacote",
      size_label: "500 g",
      image_url: null,
      status: "active",
      external_id: null,
    });
    const p = mapCatalogProduct(row, [variant]);
    expect(p.saleMode).toBe("weight");
    expect(p.pricePerKg).toBe(8.99);
    expect(p.minIncrementGrams).toBe(100);
    expect(p.weightStepGrams).toBe(100);
    expect(p.defaultGrams).toBe(500);
    expect(p.weightTolerancePercent).toBe(0);
    expect(p.categoryName).toBe("Hortifruti");
    expect(p.sku).toBe("BAN-001");
    expect(p.ean).toBe("7891234567890");
    expect(p.externalId).toBe("EXT-10");
    expect(p.storeId).toBe(row.store_id);
    expect(p.weightGrams).toBe(500);
    expect(p.volumeMl).toBe(1000);
    expect(p.variants).toEqual([
      expect.objectContaining({ id: "10-500g", price: 4.5, active: true, status: "active" }),
    ]);
  });

  it("linha legada (pré-migration) mapeia como venda por unidade", () => {
    const { sale_mode: _s, price_per_kg: _p, ...legacy } = row;
    const p = mapCatalogProduct(legacy);
    expect(p.saleMode).toBe("unit");
    expect(p.pricePerKg).toBeUndefined();
    expect(p.variants).toBeUndefined();
  });

  it("branding da loja omite campos vazios", () => {
    expect(
      mapStoreBranding({
        id: "6f1c1a3e-9a52-4a8e-9a43-1e7f1f0c2b11",
        slug: "nexxa-ecommerce",
        name: "Nexxa e-commerce",
        logo_url: null,
        primary_color: "#7c3aed",
        contact_whatsapp: "5511971714178",
        contact_email: null,
        address: null,
      }),
    ).toEqual({
      id: "6f1c1a3e-9a52-4a8e-9a43-1e7f1f0c2b11",
      slug: "nexxa-ecommerce",
      name: "Nexxa e-commerce",
      primaryColor: "#7c3aed",
      contactWhatsapp: "5511971714178",
    });
  });
});
