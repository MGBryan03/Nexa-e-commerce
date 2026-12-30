/**
 * Schemas Zod estritos das server functions SaaS (Fase 39).
 * `.strict()`: campo desconhecido é recusado, nunca ignorado em
 * silêncio — em especial preço/PII não entram por esta API.
 */
import { z } from "zod";
import {
  SAAS_FEATURE_KEYS,
  SAAS_LIMIT_KEYS,
  SAAS_ONBOARDING_STEPS,
  SAAS_PLAN_SLUGS,
  SAAS_SUBSCRIPTION_STATUSES,
  SAAS_SUPPORT_GRANT_MAX_HOURS,
  SAAS_SUPPORT_SCOPES,
  isValidTenantSlug,
  normalizeHostname,
} from "./saas-core";

export const SAAS_MIGRATION_MESSAGE =
  "A migration da Fase 39 (tabelas SaaS) ainda não foi aplicada neste ambiente. " +
  "Tenants existentes aparecem em leitura; planos, flags, assinatura, onboarding " +
  "e concessões de suporte só gravam depois da migration homologada.";

const uuid = z.string().uuid("Identificador inválido.");
const isoDateTime = z
  .string()
  .refine((value) => Number.isFinite(Date.parse(value)), "Data/hora inválida.");

export const tenantSlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .refine(isValidTenantSlug, "Slug inválido ou reservado (3–63 caracteres, letras/números/hífen).");

export const hostnameSchema = z
  .string()
  .trim()
  .transform((value, ctx) => {
    const host = normalizeHostname(value);
    if (!host) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Domínio inválido." });
      return z.NEVER;
    }
    return host;
  });

export const createTenantSchema = z
  .object({
    name: z.string().trim().min(2, "Nome do tenant muito curto.").max(120),
    slug: tenantSlugSchema,
    planSlug: z.enum(SAAS_PLAN_SLUGS),
    /** Domínio próprio opcional já no onboarding; subdomínio é o slug. */
    domain: hostnameSchema.optional(),
  })
  .strict();
export type CreateTenantInput = z.infer<typeof createTenantSchema>;

export const updateTenantPlanSchema = z
  .object({
    storeId: uuid,
    planSlug: z.enum(SAAS_PLAN_SLUGS),
  })
  .strict();
export type UpdateTenantPlanInput = z.infer<typeof updateTenantPlanSchema>;

/** Limites vivem no plano (`saas_plans.limits`), não por tenant. */
export const updatePlanLimitsSchema = z
  .object({
    planSlug: z.enum(SAAS_PLAN_SLUGS),
    limits: z
      .object(
        Object.fromEntries(
          SAAS_LIMIT_KEYS.map((key) => [
            key,
            z.number().int().min(0).max(10_000_000).nullable().optional(),
          ]),
        ) as unknown as Record<(typeof SAAS_LIMIT_KEYS)[number], z.ZodTypeAny>,
      )
      .strict()
      .optional(),
  })
  .strict();
export type UpdatePlanLimitsInput = z.infer<typeof updatePlanLimitsSchema>;

export const setFeatureFlagSchema = z
  .object({
    storeId: uuid,
    flagKey: z.enum(SAAS_FEATURE_KEYS),
    enabled: z.boolean(),
  })
  .strict();
export type SetFeatureFlagInput = z.infer<typeof setFeatureFlagSchema>;

export const updateSubscriptionSchema = z
  .object({
    storeId: uuid,
    planSlug: z.enum(SAAS_PLAN_SLUGS),
    status: z.enum(SAAS_SUBSCRIPTION_STATUSES),
    trialEndsAt: isoDateTime.nullable().optional(),
    currentPeriodEnd: isoDateTime.nullable().optional(),
  })
  .strict();
export type UpdateSubscriptionInput = z.infer<typeof updateSubscriptionSchema>;

export const addTenantDomainSchema = z
  .object({
    storeId: uuid,
    hostname: hostnameSchema,
    kind: z.enum(["subdomain", "custom"]).default("custom"),
  })
  .strict();
export type AddTenantDomainInput = z.infer<typeof addTenantDomainSchema>;

export const setOnboardingStepSchema = z
  .object({
    storeId: uuid,
    stepKey: z.enum(SAAS_ONBOARDING_STEPS.map((step) => step.key) as [string, ...string[]]),
    completed: z.boolean(),
  })
  .strict();
export type SetOnboardingStepInput = z.infer<typeof setOnboardingStepSchema>;

export const createSupportGrantSchema = z
  .object({
    storeId: uuid,
    scope: z.enum(SAAS_SUPPORT_SCOPES),
    reason: z.string().trim().min(10, "Motivo mínimo de 10 caracteres.").max(500),
    /** Validade em horas a partir de agora; teto do core/0031 (168h). */
    validHours: z.number().int().min(1).max(SAAS_SUPPORT_GRANT_MAX_HOURS),
  })
  .strict();
export type CreateSupportGrantInput = z.infer<typeof createSupportGrantSchema>;

export const revokeSupportGrantSchema = z.object({ grantId: uuid }).strict();
export type RevokeSupportGrantInput = z.infer<typeof revokeSupportGrantSchema>;

export const setTenantActiveSchema = z.object({ storeId: uuid, active: z.boolean() }).strict();
export type SetTenantActiveInput = z.infer<typeof setTenantActiveSchema>;

/** Erro de tabela/RPC inexistente = migration da fase ainda não aplicada. */
export function isMissingSaasMigrationError(
  error:
    | {
        code?: string;
        message?: string;
      }
    | null
    | undefined,
): boolean {
  if (!error) return false;
  if (error.code === "42P01" || error.code === "PGRST205" || error.code === "PGRST202") return true;
  const message = (error.message ?? "").toLowerCase();
  return (
    (message.includes("saas_") ||
      message.includes("tenant_") ||
      message.includes("support_access")) &&
    (message.includes("does not exist") ||
      message.includes("could not find") ||
      message.includes("schema cache"))
  );
}
