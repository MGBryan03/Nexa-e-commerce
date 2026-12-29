import { describe, expect, it } from "vitest";
import {
  isVariantSellable,
  resolveRequestedGrams,
  validateWeightConfig,
  weightPrice,
  withinWeightTolerance,
} from "./weight-core";

const weightCfg = {
  saleMode: "weight",
  pricePerKg: 39.9,
  minIncrementGrams: 100,
  defaultGrams: 500,
  weightTolerancePercent: 0,
};

describe("venda por peso (regras puras do servidor)", () => {
  it("preço estimado arredonda a centavos", () => {
    expect(weightPrice(39.9, 500)).toBe(19.95);
    expect(weightPrice(10, 333)).toBe(3.33);
    expect(weightPrice(59.99, 100)).toBe(6);
  });

  it("produto por unidade não exige campos de peso", () => {
    expect(validateWeightConfig({ saleMode: "unit" })).toBeNull();
    expect(validateWeightConfig({})).toBeNull();
  });

  it("produto por peso exige preço/kg, incremento e peso padrão coerentes", () => {
    expect(validateWeightConfig(weightCfg)).toBeNull();
    expect(validateWeightConfig({ saleMode: "weight" })).toMatch(/preço por kg/);
    expect(validateWeightConfig({ ...weightCfg, minIncrementGrams: null })).toMatch(/incremento/);
    expect(validateWeightConfig({ ...weightCfg, defaultGrams: 50 })).toMatch(
      /menor que o incremento/,
    );
    expect(validateWeightConfig({ ...weightCfg, defaultGrams: 550 })).toMatch(/múltiplo/);
    expect(validateWeightConfig({ ...weightCfg, weightTolerancePercent: 101 })).toMatch(
      /0% e 100%/,
    );
    expect(validateWeightConfig({ saleMode: "fracionado" })).toMatch(/unit ou weight/);
  });

  it("gramas pedidas: padrão quando ausente, múltiplo do incremento quando informado", () => {
    expect(resolveRequestedGrams(weightCfg, undefined)).toEqual({ grams: 500 });
    expect(resolveRequestedGrams(weightCfg, 300)).toEqual({ grams: 300 });
    expect(resolveRequestedGrams(weightCfg, 350)).toEqual({
      error: "Peso deve ser múltiplo de 100 g.",
    });
    expect(resolveRequestedGrams(weightCfg, 0)).toMatchObject({ error: expect.any(String) });
    expect(resolveRequestedGrams({}, undefined)).toMatchObject({ error: expect.any(String) });
  });

  it("tolerância zero: qualquer diferença exige aprovação", () => {
    expect(withinWeightTolerance(500, 500, 0)).toBe(true);
    expect(withinWeightTolerance(500, 501, 0)).toBe(false);
    expect(withinWeightTolerance(500, 499, null)).toBe(false);
    expect(withinWeightTolerance(500, 550, 10)).toBe(true);
    expect(withinWeightTolerance(500, 551, 10)).toBe(false);
  });

  it("variação vendável: ativa e com estoque (null = não controlado)", () => {
    expect(isVariantSellable({ status: "active", stock: null })).toBe(true);
    expect(isVariantSellable({ status: "active", stock: 3 })).toBe(true);
    expect(isVariantSellable({ status: "active", stock: 0 })).toBe(false);
    expect(isVariantSellable({ status: "inactive", stock: 3 })).toBe(false);
    expect(isVariantSellable({})).toBe(true);
  });
});
