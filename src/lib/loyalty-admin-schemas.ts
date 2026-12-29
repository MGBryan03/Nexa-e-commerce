import { z } from "zod";

/**
 * Fase 32 — fidelidade e recorrências (admin): validação das entradas.
 *
 * Contrato de banco (migration da Fase 32, outro agente; ver
 * docs/FASE32-FIDELIDADE-RECORRENCIA.md):
 * - `loyalty_settings` singleton (uma linha): regras de acúmulo/resgate/
 *   validade. Os nomes espelham `src/config/loyalty.ts` (fonte legada);
 *   depois da migration, a linha do banco é a fonte oficial e a config
 *   vira só o padrão de semeadura/fallback honesto.
 * - `loyalty_tiers` / `loyalty_rewards` / `loyalty_campaigns`: CRUD admin
 *   (RLS has_role(admin)). Nível NÃO promete benefício por si só:
 *   `benefit_description` é texto operacional opcional — só preencher com
 *   benefício que a loja realmente cumpre (nada fictício).
 * - `subscriptions` / `subscription_occurrences` /
 *   `order_loyalty_redemptions`: leitura admin neste painel. Recorrência
 *   gera PROPOSTA para o cliente confirmar; nunca pedido/cobrança
 *   automática.
 * - RPCs `loyalty_admin_report()` / `recurrence_admin_report()` (leitura
 *   admin) e `process_due_subscriptions()` (service_role; o admin dispara
 *   manualmente pela server function após requireSupabaseAuth +
 *   has_role(admin) + RBAC). Scheduler pg_cron é exception-safe e pode
 *   estar desativado sem pg_cron — status nunca é presumido.
 *
 * Dinheiro em centavos inteiros (`*_cents`); fração de resgate é
 * `max_redeem_share_of_order` (0–1, como na config legada). Esquemas
 * .strict(): campo desconhecido é erro, nunca descartado em silêncio —
 * aqui um campo ignorado seria uma regra que o operador achou que salvou.
 */

export const LOYALTY_MIGRATION_MESSAGE =
  "O módulo de fidelidade e recorrências requer a migration da Fase 32 (ainda não aplicada neste ambiente). Nenhuma regra, nível, recompensa ou campanha foi criado ou simulado.";

export const TIER_NAMES = ["Bronze", "Prata", "Ouro", "Diamante"] as const;

export const REWARD_TYPES = ["discount", "free_shipping"] as const;
export type RewardType = (typeof REWARD_TYPES)[number];

export const CAMPAIGN_TYPES = ["points_multiplier", "bonus_points"] as const;
export type CampaignType = (typeof CAMPAIGN_TYPES)[number];

export const SUBSCRIPTION_STATUSES = ["active", "paused", "cancelled"] as const;
export const OCCURRENCE_STATUSES = [
  "proposed",
  "accepted",
  "skipped",
  "cancelled",
  "expired",
  "converted",
] as const;
export const REDEMPTION_STATUSES = ["reserved", "confirmed", "released", "cancelled"] as const;

const uuid = z.string().uuid("Identificador inválido.");
const optionalUuid = uuid.optional();
const name = z.string().trim().min(2, "Informe um nome.").max(120);
const description = z.string().trim().max(500).nullable().optional();
const cents = z.number().int("Valor deve ser em centavos inteiros.").min(0).max(100_000_000);
const points = z.number().int("Pontos devem ser inteiros.").min(0).max(10_000_000);
const sortOrder = z.number().int().min(0).max(999).optional();
const isoDateTime = z
  .string()
  .trim()
  .refine((v) => !Number.isNaN(Date.parse(v)), "Data/hora inválida (use ISO 8601).");
const windowFields = {
  starts_at: isoDateTime.nullable().optional(),
  ends_at: isoDateTime.nullable().optional(),
};

function checkWindow(
  v: { starts_at?: string | null | undefined; ends_at?: string | null | undefined },
  ctx: z.RefinementCtx,
) {
  if (v.starts_at && v.ends_at && Date.parse(v.ends_at) <= Date.parse(v.starts_at)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["ends_at"],
      message: "O fim deve ser depois do início.",
    });
  }
}

/** Erro de tabela/RPC ausente = migration da Fase 32 ainda não aplicada. */
export function isMissingLoyaltyMigrationError(
  error: { code?: string; message?: string } | null | undefined,
): boolean {
  if (!error) return false;
  if (["42P01", "42883", "PGRST202", "PGRST205"].includes(error.code ?? "")) return true;
  const message = (error.message ?? "").toLowerCase();
  return (
    message.includes("does not exist") ||
    message.includes("could not find the table") ||
    message.includes("could not find the function") ||
    message.includes("schema cache")
  );
}

// ---------------------------------------------------------------------------
// Regras (loyalty_settings singleton)
// ---------------------------------------------------------------------------

export const saveLoyaltySettingsSchema = z
  .object({
    enabled: z.boolean(),
    /** Pontos por R$ 1,00 do subtotal confirmado (frete fora). */
    points_per_real: z.number().gt(0, "Acúmulo deve ser maior que zero.").max(100),
    /** Quantos pontos equivalem a R$ 1,00 no resgate. */
    points_per_real_redeemed: z
      .number()
      .int("Pontos por real no resgate devem ser inteiros.")
      .min(1)
      .max(100_000),
    min_redeem_points: points,
    /** Fração máxima do subtotal pagável com pontos (0 < x ≤ 1). */
    max_redeem_share_of_order: z
      .number()
      .gt(0, "Teto de resgate deve ser maior que zero.")
      .max(1, "Teto de resgate não pode passar de 100% do subtotal."),
    expiration_months: z.number().int("Validade deve ser em meses inteiros.").min(1).max(120),
    redemption_enabled: z.boolean(),
  })
  .strict();
export type SaveLoyaltySettingsInput = z.infer<typeof saveLoyaltySettingsSchema>;

// ---------------------------------------------------------------------------
// Níveis (loyalty_tiers) — Bronze/Prata/Ouro/Diamante sem benefício fictício
// ---------------------------------------------------------------------------

export const saveLoyaltyTierSchema = z
  .object({
    id: optionalUuid,
    name,
    /** Limiar de pontos acumulados (histórico) para entrar no nível. */
    min_points: points,
    sort_order: sortOrder,
    active: z.boolean(),
    /**
     * Benefício operacional real, em texto, ou null. Nunca preencher com
     * promessa que o sistema/loja não cumpre (sem desconto fictício).
     */
    benefit_description: description,
  })
  .strict();
export type SaveLoyaltyTierInput = z.infer<typeof saveLoyaltyTierSchema>;

// ---------------------------------------------------------------------------
// Recompensas (loyalty_rewards)
// ---------------------------------------------------------------------------

export const saveLoyaltyRewardSchema = z
  .object({
    id: optionalUuid,
    name,
    description,
    points_cost: points.min(1, "Custo em pontos deve ser maior que zero."),
    reward_type: z.enum(REWARD_TYPES),
    /** Só para reward_type='discount'. */
    discount_cents: cents.nullable().optional(),
    /** Só para reward_type='product' (products.id é texto neste projeto). */
    product_id: z.string().trim().min(1).max(200).nullable().optional(),
    usage_limit_total: z.number().int().min(1).max(1_000_000).nullable().optional(),
    sort_order: sortOrder,
    active: z.boolean(),
    ...windowFields,
  })
  .strict()
  .superRefine((v, ctx) => {
    checkWindow(v, ctx);
    if (v.reward_type === "discount" && !(v.discount_cents != null && v.discount_cents > 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["discount_cents"],
        message: "Recompensa de desconto exige valor maior que zero (centavos).",
      });
    }
    if (v.reward_type !== "discount" && v.discount_cents != null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["discount_cents"],
        message: "Valor de desconto só vale para recompensa do tipo desconto.",
      });
    }
  });
export type SaveLoyaltyRewardInput = z.infer<typeof saveLoyaltyRewardSchema>;

// ---------------------------------------------------------------------------
// Campanhas de pontos (loyalty_campaigns)
// ---------------------------------------------------------------------------

export const saveLoyaltyCampaignSchema = z
  .object({
    id: optionalUuid,
    name,
    description,
    campaign_type: z.enum(CAMPAIGN_TYPES),
    /** Só para points_multiplier (ex.: 2 = pontos em dobro). */
    multiplier: z
      .number()
      .gt(1, "Multiplicador deve ser maior que 1.")
      .max(100)
      .nullable()
      .optional(),
    /** Só para bonus_points (pontos extras por pedido confirmado). */
    bonus_points: points.min(1).nullable().optional(),
    min_subtotal_cents: cents.nullable().optional(),
    active: z.boolean(),
    ...windowFields,
  })
  .strict()
  .superRefine((v, ctx) => {
    checkWindow(v, ctx);
    if (v.campaign_type === "points_multiplier" && v.multiplier == null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["multiplier"],
        message: "Campanha multiplicadora exige o multiplicador.",
      });
    }
    if (v.campaign_type !== "points_multiplier" && v.multiplier != null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["multiplier"],
        message: "Multiplicador só vale para campanha multiplicadora.",
      });
    }
    if (v.campaign_type === "bonus_points" && v.bonus_points == null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["bonus_points"],
        message: "Campanha de bônus exige os pontos extras.",
      });
    }
    if (v.campaign_type !== "bonus_points" && v.bonus_points != null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["bonus_points"],
        message: "Pontos extras só valem para campanha de bônus.",
      });
    }
  });
export type SaveLoyaltyCampaignInput = z.infer<typeof saveLoyaltyCampaignSchema>;

// ---------------------------------------------------------------------------
// Leituras / ações
// ---------------------------------------------------------------------------

export const loyaltyIdSchema = z.object({ id: uuid }).strict();
export type LoyaltyIdInput = z.infer<typeof loyaltyIdSchema>;

export const emptyLoyaltySchema = z.object({}).strict();
export type EmptyLoyaltyInput = z.infer<typeof emptyLoyaltySchema>;

export const listRecurrencesAdminSchema = z
  .object({
    status: z.enum(SUBSCRIPTION_STATUSES).optional(),
    occurrence_status: z.enum(OCCURRENCE_STATUSES).optional(),
    limit: z.number().int().min(1).max(500).optional(),
  })
  .strict();
export type ListRecurrencesAdminInput = z.infer<typeof listRecurrencesAdminSchema>;

export const listRedemptionsAdminSchema = z
  .object({
    status: z.enum(REDEMPTION_STATUSES).optional(),
    limit: z.number().int().min(1).max(500).optional(),
  })
  .strict();
export type ListRedemptionsAdminInput = z.infer<typeof listRedemptionsAdminSchema>;
