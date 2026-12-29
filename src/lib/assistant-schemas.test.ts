import { describe, expect, it } from "vitest";
import {
  assistantAdminAggregatesSchema,
  assistantPersonalizationSchema,
  assistantRateLimitSchema,
  assistantRequestSchema,
  assistantTextSchema,
  providerCostEstimateSchema,
} from "./assistant-schemas";

describe("schemas do assistente: strict e limites", () => {
  it("aceita pedido válido e rejeita campo desconhecido (preço do cliente nunca)", () => {
    const ok = assistantRequestSchema.parse({
      goal: "weekly",
      budgetReais: 200,
      people: 4,
      preferences: ["Marca Boa"],
      restrictions: ["sem lactose"],
      unavailableProductIds: ["p1"],
    });
    expect(ok.goal).toBe("weekly");
    expect(() => assistantRequestSchema.parse({ goal: "weekly", totalCents: 1 })).toThrow();
    expect(() => assistantRequestSchema.parse({ goal: "weekly", price: 0.01 })).toThrow();
    expect(() => assistantRequestSchema.parse({ goal: "festa" })).toThrow();
  });

  it("impõe limites de orçamento, pessoas, texto e listas", () => {
    expect(() => assistantRequestSchema.parse({ goal: "weekly", budgetReais: 0 })).toThrow();
    expect(() => assistantRequestSchema.parse({ goal: "weekly", budgetReais: 100_001 })).toThrow();
    expect(() => assistantRequestSchema.parse({ goal: "weekly", budgetReais: NaN })).toThrow();
    expect(() => assistantRequestSchema.parse({ goal: "barbecue", people: 0 })).toThrow();
    expect(() => assistantRequestSchema.parse({ goal: "barbecue", people: 201 })).toThrow();
    expect(() => assistantRequestSchema.parse({ goal: "barbecue", people: 2.5 })).toThrow();
    expect(() =>
      assistantRequestSchema.parse({ goal: "custom", query: "x".repeat(501) }),
    ).toThrow();
    expect(() =>
      assistantRequestSchema.parse({
        goal: "weekly",
        preferences: Array.from({ length: 11 }, (_, i) => `pref-${i}`),
      }),
    ).toThrow();
    expect(() =>
      assistantRequestSchema.parse({ goal: "weekly", restrictions: ["x".repeat(81)] }),
    ).toThrow();
    expect(() =>
      assistantRequestSchema.parse({
        goal: "weekly",
        unavailableProductIds: Array.from({ length: 51 }, (_, i) => `p${i}`),
      }),
    ).toThrow();
  });

  it("customizado exige consulta; alternativas exige referência ou descrição", () => {
    expect(() => assistantRequestSchema.parse({ goal: "custom" })).toThrow(/Descreva/);
    expect(assistantRequestSchema.parse({ goal: "custom", query: "shampoo" }).query).toBe(
      "shampoo",
    );
    expect(() => assistantRequestSchema.parse({ goal: "alternatives" })).toThrow(
      /produto indisponível/,
    );
    expect(
      assistantRequestSchema.parse({ goal: "alternatives", unavailableProductIds: ["p1"] }).goal,
    ).toBe("alternatives");
    expect(
      assistantRequestSchema.parse({ goal: "alternatives", query: "alternativa ao leite" }).goal,
    ).toBe("alternatives");
  });

  it("personalização, texto, agregados, rate limit e custo são strict com limites", () => {
    expect(
      assistantPersonalizationSchema.parse({
        favoriteIds: ["a"],
        historyIds: ["b"],
        pantryIds: ["c"],
        excludePantry: true,
      }).excludePantry,
    ).toBe(true);
    expect(() =>
      assistantPersonalizationSchema.parse({ favoriteIds: ["a"], userId: "outro" }),
    ).toThrow();
    expect(() =>
      assistantPersonalizationSchema.parse({
        favoriteIds: Array.from({ length: 201 }, (_, i) => `p${i}`),
      }),
    ).toThrow();

    expect(assistantTextSchema.parse({ text: "churrasco para 10" }).text).toMatch(/churrasco/);
    expect(() => assistantTextSchema.parse({ text: "x".repeat(1001) })).toThrow();
    expect(() => assistantTextSchema.parse({ text: "oi", admin: true })).toThrow();

    expect(
      assistantAdminAggregatesSchema.parse({ salesByProductId: { p1: 10 }, limit: 5 }).limit,
    ).toBe(5);
    expect(() => assistantAdminAggregatesSchema.parse({ salesByProductId: { p1: -1 } })).toThrow();
    expect(() => assistantAdminAggregatesSchema.parse({ limit: 51 })).toThrow();

    expect(assistantRateLimitSchema.parse({ limit: 20, windowMs: 60_000 }).limit).toBe(20);
    expect(() => assistantRateLimitSchema.parse({ limit: 0, windowMs: 60_000 })).toThrow();
    expect(() => assistantRateLimitSchema.parse({ limit: 20, windowMs: 10 })).toThrow();

    expect(
      providerCostEstimateSchema.parse({ inputTokens: 1000, outputTokens: 500 }).inputTokens,
    ).toBe(1000);
    expect(() => providerCostEstimateSchema.parse({ inputTokens: -1, outputTokens: 0 })).toThrow();
    expect(() =>
      providerCostEstimateSchema.parse({
        inputTokens: 0,
        outputTokens: 0,
        apiKey: "segredo",
      }),
    ).toThrow();
  });
});
