import { describe, expect, it } from "vitest";
import { CSV_FIELDS, exportCSV, previewCSV } from "./product-csv";
import type { ProductInput } from "./admin.functions";

const existing: ProductInput[] = [
  {
    id: "1",
    name: "Arroz 5kg",
    brand: "Marca",
    category_slug: "mercearia",
    price: 20,
    old_price: null,
    unit: "pct",
    emoji: "🍚",
    image_url: null,
    stock: 10,
    active: true,
    featured: false,
    status: "active",
    sale_mode: "unit",
  },
];

describe("CSV Fase 17", () => {
  it("expõe os campos novos e nunca exporta custo", () => {
    for (const field of [
      "category_name",
      "sale_mode",
      "price_per_kg",
      "min_increment_grams",
      "default_grams",
      "weight_tolerance_percent",
      "weight_value",
      "weight_unit",
      "volume_value",
      "volume_unit",
      "external_id",
      "external_source",
      "store_id",
    ])
      expect(CSV_FIELDS).toContain(field);
    expect(CSV_FIELDS).not.toContain("cost_price" as never);
    const csv = exportCSV(existing);
    expect(csv).toContain("sale_mode");
    expect(csv).not.toContain("cost");
  });

  it("importa produto por peso com números em vírgula decimal", () => {
    const text = [
      "id,name,brand,category_slug,category_name,price,unit,status,sale_mode,price_per_kg,min_increment_grams,default_grams,weight_tolerance_percent,external_id,external_source",
      '2,Banana Prata,Hortifruti,hortifruti,Hortifruti,"8,99",kg,active,weight,"8,99",100,500,0,EXT-2,nexapdv',
    ].join("\n");
    const preview = previewCSV(text, existing);
    expect(preview.errors).toEqual([]);
    expect(preview.actions).toEqual(["Criar"]);
    const p = preview.products[0]!;
    expect(p.sale_mode).toBe("weight");
    expect(p.price_per_kg).toBe(8.99);
    expect(p.min_increment_grams).toBe(100);
    expect(p.default_grams).toBe(500);
    expect(p.category_name).toBe("Hortifruti");
    expect(p.external_id).toBe("EXT-2");
    expect(p.external_source).toBe("nexapdv");
  });

  it("recusa produto por peso incompleto na importação", () => {
    const text = [
      "id,name,brand,category_slug,price,unit,status,sale_mode",
      "3,Queijo,Frios,frios,59.9,kg,active,weight",
    ].join("\n");
    const preview = previewCSV(text, existing);
    expect(preview.products).toEqual([]);
    expect(preview.errors.join(" ")).toMatch(/preço por kg/);
  });

  it("coluna ausente preserva o valor atual; sale_mode vazio idem", () => {
    const text = ["id,price,sale_mode", "1,22.5,"].join("\n");
    const preview = previewCSV(text, existing);
    expect(preview.errors).toEqual([]);
    expect(preview.products[0]!.price).toBe(22.5);
    expect(preview.products[0]!.sale_mode).toBe("unit");
    expect(preview.products[0]!.name).toBe("Arroz 5kg");
  });

  it("peso/volume com valor e unidade importam juntos", () => {
    const text = [
      "id,name,brand,category_slug,price,unit,status,weight_value,weight_unit,volume_value,volume_unit",
      "4,Leite 1L,Marca,frios,5.49,un,active,1030,g,1,l",
    ].join("\n");
    const preview = previewCSV(text, existing);
    expect(preview.errors).toEqual([]);
    expect(preview.products[0]!.weight_value).toBe(1030);
    expect(preview.products[0]!.volume_unit).toBe("l");
  });
});
