import { z } from "zod";
import { ASSISTANT_GOALS } from "@/lib/assistant-core";

/**
 * Fase 34 (unidade 1) — schemas de entrada do assistente (zod strict).
 *
 * Forma e limites aqui; a regra pura (catálogo, orçamento, restrições,
 * sanitização) vive em `assistant-core.ts`. Campo desconhecido é erro,
 * nunca descartado em silêncio: num assistente, campo ignorado seria
 * orçamento/restrição que a pessoa achou que informou.
 *
 * Nenhum schema aceita preço, total ou estoque do cliente — o plano é
 * sempre recalculado do catálogo atual no core.
 */

const id = z.string().trim().min(1, "Identificador inválido.").max(120);
const shortText = z.string().trim().min(1).max(80);
const idList = (max: number) => z.array(id).max(max);

export const assistantGoalSchema = z.enum(ASSISTANT_GOALS);

export const assistantRequestSchema = z
  .object({
    goal: assistantGoalSchema,
    budgetReais: z
      .number()
      .finite()
      .min(0.01, "Orçamento deve ser positivo.")
      .max(100_000, "Orçamento acima do limite aceito.")
      .optional(),
    people: z.number().int("Número de pessoas deve ser inteiro.").min(1).max(200).optional(),
    query: z.string().trim().min(1).max(500).optional(),
    preferences: z.array(shortText).max(10).optional(),
    restrictions: z.array(shortText).max(10).optional(),
    unavailableProductIds: idList(50).optional(),
  })
  .strict()
  .superRefine((request, ctx) => {
    if (request.goal === "custom" && !request.query)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["query"],
        message: "Descreva o que procura para a lista personalizada.",
      });
    if (
      request.goal === "alternatives" &&
      !request.query &&
      !(request.unavailableProductIds && request.unavailableProductIds.length > 0)
    )
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["unavailableProductIds"],
        message: "Informe o produto indisponível ou descreva a alternativa procurada.",
      });
  });

export const assistantPersonalizationSchema = z
  .object({
    favoriteIds: idList(200).optional(),
    historyIds: idList(200).optional(),
    pantryIds: idList(200).optional(),
    excludePantry: z.boolean().optional(),
  })
  .strict();

/** Texto livre para o parser determinístico (sanitizado no core). */
export const assistantTextSchema = z
  .object({
    text: z.string().trim().min(1, "Escreva o pedido.").max(1000),
  })
  .strict();

export const assistantAdminAggregatesSchema = z
  .object({
    salesByProductId: z.record(id, z.number().finite().min(0).max(1_000_000_000)).optional(),
    lowStockThreshold: z.number().int().min(0).max(1000).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  })
  .strict();

export const assistantRateLimitSchema = z
  .object({
    limit: z.number().int().min(1).max(10_000),
    windowMs: z.number().int().min(1000).max(86_400_000),
  })
  .strict();

export const providerCostEstimateSchema = z
  .object({
    inputTokens: z.number().int().min(0).max(10_000_000),
    outputTokens: z.number().int().min(0).max(10_000_000),
    inputCentsPerMillionTokens: z.number().finite().min(0).max(1_000_000).optional(),
    outputCentsPerMillionTokens: z.number().finite().min(0).max(1_000_000).optional(),
  })
  .strict();

export type AssistantRequestInput = z.infer<typeof assistantRequestSchema>;
export type AssistantPersonalizationInput = z.infer<typeof assistantPersonalizationSchema>;
export type AssistantTextInput = z.infer<typeof assistantTextSchema>;
export type AssistantAdminAggregatesInput = z.infer<typeof assistantAdminAggregatesSchema>;
export type AssistantRateLimitInput = z.infer<typeof assistantRateLimitSchema>;
export type ProviderCostEstimateInputSchema = z.infer<typeof providerCostEstimateSchema>;
