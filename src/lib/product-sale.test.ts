import { describe, expect, it } from "vitest";
import type { Product } from "@/data/products";
import {
  formatGrams,
  formatVariantsText,
  getSaleMode,
  getVariants,
  getWeightConfig,
  parseVariantsText,
  weightNotice,
} from "./product-sale";

const base: Product = {
  id: "1",
  name: "Queijo",
  brand: "B",
  price: 40,
  unit: "kg",
  category: "c",
  emoji: "x",
};

describe("venda por peso", () => {
  it("produto sem campos novos é unidade; sale_mode/saleMode weight é peso", () => {
    expect(getSaleMode(base)).toBe("unit");
    expect(getSaleMode({ ...base, saleMode: "weight" })).toBe("weight");
    expect(getSaleMode({ ...base, sale_mode: "weight" } as Product)).toBe("weight");
  });

  it("config lê nomes do backend (min_increment_grams/default_grams)", () => {
    const cfg = getWeightConfig({
      ...base,
      saleMode: "weight",
      pricePerKg: 39.9,
      minIncrementGrams: 250,
      defaultGrams: 500,
    });
    expect(cfg).toMatchObject({
      stepGrams: 250,
      minGrams: 500,
      pricePerKg: 39.9,
      tolerancePercent: 0,
    });
    expect(weightNotice(cfg)).toContain("Sem tolerância");
    expect(weightNotice({ ...cfg, tolerancePercent: 5 })).toContain("5%");
  });

  it("formata gramas e kg", () => {
    expect(formatGrams(500)).toBe("500 g");
    expect(formatGrams(1000)).toBe("1 kg");
    expect(formatGrams(1500)).toBe("1,5 kg");
  });

  it("variações do banco (status/packaging) viram opção da UI", () => {
    const variants = getVariants({
      ...base,
      variants: [
        { id: "a", name: "Pacote", packaging: "500 g", price: 10, status: "active" },
        { id: "b", name: "Pacote", packaging: "1 kg", price: 18, status: "archived" },
      ],
    });
    expect(variants[0]).toMatchObject({ name: "Pacote · 500 g", active: true });
    expect(variants[1]?.active).toBe(false);
  });
});

describe("variações em texto (admin)", () => {
  it("lê linhas estruturadas e gera código do nome", () => {
    const { variants, errors } = parseVariantsText(
      "500g | Pacote 500 g | 12,90 | 20 | SKU1\nPacote 1 kg; 22,90;;",
    );
    expect(errors).toEqual([]);
    expect(variants[0]).toEqual({
      id: "500g",
      name: "Pacote 500 g",
      price: 12.9,
      stock: 20,
      sku: "SKU1",
    });
    expect(variants[1]?.id).toBe("pacote-1-kg");
    expect(formatVariantsText(variants)).toContain("500g | Pacote 500 g | 12.9 | 20 | SKU1");
  });

  it("aponta repetida e preço inválido", () => {
    const { errors } = parseVariantsText("a | Um | 10 |\na | Outro | 10 |\nb | Ruim | xyz |");
    expect(errors).toHaveLength(2);
  });
});
