import { z } from "zod";
import {
  CAMPAIGN_STATUSES,
  CAMPAIGN_TYPES,
  CRM_CHANNELS,
  DELIVERY_STATUSES,
  SEGMENT_KINDS,
  TICKET_CATEGORIES,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
  validateCampaignDraft,
  validateSegmentCriteria,
  type SegmentCriteria,
} from "@/lib/crm-core";

/**
 * Fase 33 — CRM/campanhas/suporte: schemas de entrada (zod `.strict()`),
 * alinhados ao contrato da migration 0024.
 *
 * Forma e limites aqui; regra pura vem de `crm-core.ts` (critérios de
 * segmento, rascunho de campanha) e a imposição final é do banco
 * (RLS/RPC). Campo desconhecido é erro, nunca descartado em silêncio —
 * num CRM, campo ignorado seria critério/consentimento que o operador
 * achou que salvou.
 *
 * Entradas em camelCase (contrato da UI); as server functions traduzem
 * para colunas/args do banco. `secretRef` é só o NOME da referência do
 * segredo (padrão do banco: maiúsculas/números/_), nunca o valor.
 * `provider` segue o padrão do banco (slug minúsculo).
 */

export const CRM_MIGRATION_MESSAGE =
  "O CRM (clientes, segmentos, campanhas, consentimento e suporte) requer a migration da Fase 33 (0024), ainda não aplicada neste ambiente. Nada foi criado, enfileirado ou simulado.";

export const CRM_ADAPTER_NOT_CONFIGURED_MESSAGE =
  "Adapter de envio externo não configurado: nenhuma mensagem externa é enviada ou simulada. Entregas de canal desligado ficam aguardando provedor; com provedor ligado e sem adapter, o outbox registra falha provider_not_configured. Só a notificação no app envia de verdade.";

/** Erro de tabela/RPC/coluna ausente = migration da Fase 33 não aplicada. */
export function isMissingCrmMigrationError(
  error: { code?: string; message?: string } | null | undefined,
): boolean {
  if (!error) return false;
  if (["42P01", "42703", "42883", "PGRST202", "PGRST204", "PGRST205"].includes(error.code ?? ""))
    return true;
  const message = (error.message ?? "").toLowerCase();
  return (
    message.includes("does not exist") ||
    message.includes("could not find") ||
    message.includes("schema cache")
  );
}

const uuid = z.string().uuid("Identificador inválido.");
const name = z.string().trim().min(2, "Informe um nome.").max(120);
const description = z.string().trim().max(500).nullable();
const limit = z.number().int().min(1).max(200).default(50);
const offset = z.number().int().min(0).max(100_000).default(0);
const idempotencyKey = z.string().trim().min(8).max(120);
const isoDateTime = z
  .string()
  .trim()
  .refine((v) => !Number.isNaN(Date.parse(v)), "Data/hora inválida (use ISO 8601).");

export const crmChannelSchema = z.enum(CRM_CHANNELS);
export const campaignTypeSchema = z.enum(CAMPAIGN_TYPES);
export const campaignStatusSchema = z.enum(CAMPAIGN_STATUSES);
export const deliveryStatusSchema = z.enum(DELIVERY_STATUSES);
export const segmentKindSchema = z.enum(SEGMENT_KINDS);
export const ticketStatusSchema = z.enum(TICKET_STATUSES);
export const ticketPrioritySchema = z.enum(TICKET_PRIORITIES);
export const ticketCategorySchema = z.enum(TICKET_CATEGORIES);

// ---------------------------------------------------------------------------
// Clientes e segmentos
// ---------------------------------------------------------------------------

export const listCrmCustomersSchema = z
  .object({
    search: z.string().trim().max(120).nullable().optional(),
    limit,
    offset,
  })
  .strict();
export type ListCrmCustomersInput = z.infer<typeof listCrmCustomersSchema>;

const optionalInt = (min: number, max: number) =>
  z.number().int("Informe um número inteiro.").min(min).max(max).nullable().optional();

export const segmentCriteriaSchema = z
  .object({
    kind: segmentKindSchema,
    days: optionalInt(1, 3650),
    minOrders: optionalInt(0, 10_000),
    minPoints: optionalInt(0, 100_000_000),
    categorySlug: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9][a-z0-9-]{0,79}$/, "Categoria inválida (use o slug).")
      .nullable()
      .optional(),
    month: optionalInt(1, 12),
  })
  .strict()
  .superRefine((value, ctx) => {
    for (const message of validateSegmentCriteria(value as SegmentCriteria)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    }
  });
export type SegmentCriteriaInput = z.infer<typeof segmentCriteriaSchema>;

export const listCrmSegmentsSchema = z
  .object({
    /** Inclui segmentos arquivados (active=false no banco). */
    includeArchived: z.boolean().default(false),
    limit,
    offset,
  })
  .strict();
export type ListCrmSegmentsInput = z.infer<typeof listCrmSegmentsSchema>;

export const saveCrmSegmentSchema = z
  .object({
    id: uuid.optional(),
    name,
    description: description.optional(),
    criteria: segmentCriteriaSchema,
  })
  .strict();
export type SaveCrmSegmentInput = z.infer<typeof saveCrmSegmentSchema>;

export const crmIdSchema = z.object({ id: uuid }).strict();
export type CrmIdInput = z.infer<typeof crmIdSchema>;

export const previewCrmSegmentSchema = z
  .object({
    /** Critérios ainda não salvos, ou segmento salvo via `segmentId`. */
    criteria: segmentCriteriaSchema.optional(),
    segmentId: uuid.optional(),
  })
  .strict()
  .refine((v) => (v.criteria == null) !== (v.segmentId == null), {
    message: "Informe os critérios ou o segmento salvo (só um dos dois).",
  });
export type PreviewCrmSegmentInput = z.infer<typeof previewCrmSegmentSchema>;

// ---------------------------------------------------------------------------
// Campanhas e entregas
// ---------------------------------------------------------------------------

export const listCrmCampaignsSchema = z
  .object({
    status: campaignStatusSchema.nullable().optional(),
    channel: crmChannelSchema.nullable().optional(),
    limit,
    offset,
  })
  .strict();
export type ListCrmCampaignsInput = z.infer<typeof listCrmCampaignsSchema>;

export const saveCrmCampaignSchema = z
  .object({
    id: uuid.optional(),
    name,
    type: campaignTypeSchema,
    channel: crmChannelSchema,
    /** Segmento é obrigatório para enfileirar (enqueue recusa sem). */
    segmentId: uuid,
    subject: z.string().trim().max(120).nullable().optional(),
    body: z.string().trim().min(1, "Informe o texto da mensagem.").max(500),
    couponCode: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z0-9][A-Z0-9_-]{2,39}$/, "Código de cupom inválido.")
      .nullable()
      .optional(),
    scheduledAt: isoDateTime.nullable().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    for (const message of validateCampaignDraft(value)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    }
  });
export type SaveCrmCampaignInput = z.infer<typeof saveCrmCampaignSchema>;

export const enqueueCrmCampaignSchema = z
  .object({
    id: uuid,
    /** Dedupe é do banco (status + dedupe_key); chave aceita p/ a UI. */
    idempotencyKey: idempotencyKey.optional(),
  })
  .strict();
export type EnqueueCrmCampaignInput = z.infer<typeof enqueueCrmCampaignSchema>;

export const listCrmDeliveriesSchema = z
  .object({
    campaignId: uuid,
    status: deliveryStatusSchema.nullable().optional(),
    limit,
    offset,
  })
  .strict();
export type ListCrmDeliveriesInput = z.infer<typeof listCrmDeliveriesSchema>;

export const crmCampaignReportSchema = z.object({ campaignId: uuid }).strict();
export type CrmCampaignReportInput = z.infer<typeof crmCampaignReportSchema>;

// ---------------------------------------------------------------------------
// Provedores externos (por canal; adapter ainda não operante)
// ---------------------------------------------------------------------------

/** Slug do provedor, padrão do banco. */
export const providerSlugSchema = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9_-]{1,63}$/, "Provedor inválido (slug minúsculo: letras, números, _ e -).");

/**
 * Referência do segredo: só o nome (ex.: `CRM_EMAIL_API_KEY`), nunca o
 * valor. Padrão do banco: maiúsculas, números e _.
 */
export const secretRefSchema = z
  .string()
  .trim()
  .regex(
    /^[A-Z][A-Z0-9_]{2,127}$/,
    "secret_ref é só o nome da referência (MAIÚSCULAS, números e _), nunca o valor do segredo.",
  );

const channelProviderSchema = z
  .object({
    enabled: z.boolean(),
    provider: providerSlugSchema.nullable(),
    secretRef: secretRefSchema.nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.enabled && !value.provider) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["provider"],
        message: "Canal externo ligado exige o provedor configurado.",
      });
    }
    if (value.enabled && !value.secretRef) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["secretRef"],
        message: "Canal externo ligado exige o secret_ref (nome da referência do segredo).",
      });
    }
  });
export type ChannelProviderInput = z.infer<typeof channelProviderSchema>;

export const updateCrmProviderSettingsSchema = z
  .object({
    email: channelProviderSchema,
    whatsapp: channelProviderSchema,
    push: channelProviderSchema,
    /** Teto de marketing por cliente: máx. em `frequencyCapDays` dias (0 = sem teto). */
    frequencyCapMax: z.number().int().min(1).max(100),
    frequencyCapDays: z.number().int().min(0).max(365),
  })
  .strict();
export type UpdateCrmProviderSettingsInput = z.infer<typeof updateCrmProviderSettingsSchema>;

// ---------------------------------------------------------------------------
// Suporte (admin e cliente)
// ---------------------------------------------------------------------------

export const listSupportTicketsAdminSchema = z
  .object({
    status: ticketStatusSchema.nullable().optional(),
    priority: ticketPrioritySchema.nullable().optional(),
    category: ticketCategorySchema.nullable().optional(),
    search: z.string().trim().max(120).nullable().optional(),
    limit,
    offset,
  })
  .strict();
export type ListSupportTicketsAdminInput = z.infer<typeof listSupportTicketsAdminSchema>;

export const updateSupportTicketAdminSchema = z
  .object({
    id: uuid,
    status: ticketStatusSchema.nullable().optional(),
    priority: ticketPrioritySchema.nullable().optional(),
    /** `null` explícito desatribui; ausente mantém. */
    assignedTo: uuid.nullable().optional(),
    /** Nota interna da equipe; nunca vai para o cliente. */
    internalNote: z.string().trim().min(1).max(4000).nullable().optional(),
  })
  .strict()
  .refine(
    (v) => v.status != null || v.priority != null || v.assignedTo !== undefined || !!v.internalNote,
    { message: "Informe o que muda no chamado (status, prioridade, responsável ou nota)." },
  );
export type UpdateSupportTicketAdminInput = z.infer<typeof updateSupportTicketAdminSchema>;

export const replySupportTicketSchema = z
  .object({
    id: uuid,
    body: z.string().trim().min(1, "Escreva a resposta.").max(4000),
    idempotencyKey: idempotencyKey.optional(),
  })
  .strict();
export type ReplySupportTicketInput = z.infer<typeof replySupportTicketSchema>;

export const listMySupportTicketsSchema = z.object({ limit, offset }).strict();
export type ListMySupportTicketsInput = z.infer<typeof listMySupportTicketsSchema>;

export const createSupportTicketSchema = z
  .object({
    subject: z.string().trim().min(3, "Informe o assunto.").max(160),
    category: ticketCategorySchema,
    /** Cliente não se marca urgente; urgência é triagem da equipe. */
    priority: z.enum(["low", "normal", "high"]).default("normal"),
    body: z.string().trim().min(1, "Descreva o problema.").max(4000),
    orderId: uuid.nullable().optional(),
    idempotencyKey: idempotencyKey.optional(),
  })
  .strict();
export type CreateSupportTicketInput = z.infer<typeof createSupportTicketSchema>;

// ---------------------------------------------------------------------------
// Consentimento do próprio cliente
// ---------------------------------------------------------------------------

export const setMyCrmConsentSchema = z
  .object({
    channel: crmChannelSchema,
    granted: z.boolean(),
    /** Origem declarada (ex.: "preferencias"); aceita p/ a UI/auditoria. */
    source: z
      .string()
      .trim()
      .min(2)
      .max(60)
      .regex(/^[a-z0-9_-]+$/i, "Origem do consentimento inválida.")
      .default("preferencias"),
  })
  .strict();
export type SetMyCrmConsentInput = z.infer<typeof setMyCrmConsentSchema>;

export const emptyCrmSchema = z.object({}).strict();
export type EmptyCrmInput = z.infer<typeof emptyCrmSchema>;

export const setMyBirthDateSchema = z
  .object({
    birthDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable(),
  })
  .strict();
export type SetMyBirthDateInput = z.infer<typeof setMyBirthDateSchema>;
