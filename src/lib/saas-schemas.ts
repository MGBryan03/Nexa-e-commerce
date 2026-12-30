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
  isValidTenantDomain,
  isValidTenantSlug,
} from "./saas-core";

export const SAAS_MIGRATION_MESSAGE =
  "A migration da Fase 39 (tabelas SaaS) ainda não foi aplicada neste ambiente. " +
  "Tenants existentes aparecem em leitura; planos, flags, assinatura, onboarding " +
  "e concessões de suporte só gravam depois da migration homologada.";

const uuid = z.string().uuid("Identificador inválido.");

/**
 * Data/hora completa com fuso explícito. `Date.parse` sozinho aceita
 * "31/12/2026", data sem hora (meia-noite UTC) e rola 31/02 para
 * março — vencimento de trial/período não pode mudar em silêncio.
 */
const ISO_DATE_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2})$/;
const isoDateTime = z.string().refine((value) => {
  const match = ISO_DATE_TIME_RE.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  const [, year, month, day, hour, minute, second] = match;
  const probe = new Date(
    Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute),
      Number(second ?? 0),
    ),
  );
  return (
    probe.getUTCFullYear() === Number(year) &&
    probe.getUTCMonth() === Number(month) - 1 &&
    probe.getUTCDate() === Number(day) &&
    probe.getUTCHours() === Number(hour) &&
    probe.getUTCMinutes() === Number(minute)
  );
}, "Data/hora inválida (use ISO 8601 com fuso, ex.: 2027-01-31T23:59:59-03:00).");

export const tenantSlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .refine(isValidTenantSlug, "Slug inválido ou reservado (3–63 caracteres, letras/números/hífen).");

/**
 * Domínio do tenant como digitado (só caixa/espaço normalizam):
 * esquema, porta, caminho e userinfo são recusados em vez de
 * removidos em silêncio, e `localhost`/IP/rótulo único não registram.
 */
export const hostnameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .refine(isValidTenantDomain, "Domínio inválido (ex.: loja.exemplo.com.br).");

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

/**
 * Personalização (marca/contato) do tenant em `stores` — mesmas
 * regras das colunas da 0008. Campo vazio vira `null` (limpa o
 * valor), nunca string vazia gravada. Slug não muda aqui: trocar
 * slug quebra domínio/links e é operação separada.
 */
const emptyToNull = <T extends z.ZodTypeAny>(schema: T) =>
  schema
    .nullable()
    .optional()
    .or(z.literal("").transform(() => null));
export const updateTenantBrandingSchema = z
  .object({
    storeId: uuid,
    name: z.string().trim().min(2, "Informe o nome do tenant.").max(120),
    logoUrl: emptyToNull(
      z
        .string()
        .trim()
        .max(1000)
        .regex(/^https:\/\//, "A logo precisa ser um link https."),
    ),
    primaryColor: emptyToNull(
      z
        .string()
        .trim()
        .regex(/^#[0-9a-fA-F]{6}$/, "Cor principal no formato #RRGGBB."),
    ),
    contactWhatsapp: emptyToNull(
      z
        .string()
        .trim()
        .regex(/^[0-9]{10,15}$/, "WhatsApp: só dígitos, com DDI+DDD."),
    ),
    contactEmail: emptyToNull(z.string().trim().email("E-mail inválido.").max(160)),
    address: emptyToNull(z.string().trim().min(1).max(400)),
  })
  .strict();
export type UpdateTenantBrandingInput = z.infer<typeof updateTenantBrandingSchema>;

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
  if (
    error.code === "42P01" ||
    error.code === "42883" ||
    error.code === "PGRST205" ||
    error.code === "PGRST202"
  )
    return true;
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
