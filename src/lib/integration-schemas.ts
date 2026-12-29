import { z } from "zod";

/**
 * Fase 21 — validação das entradas do módulo de integração ERP/PDV.
 *
 * Como em stock-schemas.ts, os esquemas são .strict(): campo
 * desconhecido é erro, nunca descartado em silêncio — aqui um campo
 * ignorado poderia ser um segredo colado no lugar errado ou uma
 * authority que o operador achou que salvou.
 *
 * Regras que este arquivo garante antes do banco (a migration 0012
 * reforça todas com CHECK/RLS):
 * - conexão nasce 'disconnected'; 'connected' exige homologated_at +
 *   docs_received + credentials_configured (configurar ≠ homologar ≠
 *   ligar em produção);
 * - secret_ref é só o NOME da variável/cofre (MAIÚSCULO_COM_UNDERSCORE),
 *   nunca o valor do segredo;
 * - config não aceita chave de segredo em nenhum nível;
 * - authority é por domínio: 'nexxa' (local manda), 'erp' (externo
 *   manda) ou 'shared'; domínio ausente = 'nexxa'.
 */

export const INTEGRATION_MIGRATION_MESSAGE =
  "O módulo de integração ERP/PDV requer a migration 0012 (ainda não aplicada neste ambiente).";

export const INTEGRATION_PROVIDERS = ["sip", "nexapdv", "generic_erp", "generic_pdv"] as const;
export type IntegrationProvider = (typeof INTEGRATION_PROVIDERS)[number];

export const INTEGRATION_ADAPTERS = ["rest", "webhook", "file", "local_agent"] as const;
export type IntegrationAdapter = (typeof INTEGRATION_ADAPTERS)[number];

export const INTEGRATION_STATUSES = [
  "disconnected",
  "configured",
  "homologation",
  "connected",
  "error",
] as const;
export type IntegrationStatus = (typeof INTEGRATION_STATUSES)[number];

export const INTEGRATION_DOMAINS = ["catalog", "price", "promo", "stock", "orders"] as const;
export type IntegrationDomain = (typeof INTEGRATION_DOMAINS)[number];

export const INTEGRATION_AUTHORITY_VALUES = ["nexxa", "erp", "shared"] as const;
export type IntegrationAuthorityValue = (typeof INTEGRATION_AUTHORITY_VALUES)[number];

export type IntegrationAuthority = Partial<Record<IntegrationDomain, IntegrationAuthorityValue>>;

export const INTEGRATION_ENTITY_TYPES = [
  "product",
  "variant",
  "category",
  "order",
  "customer",
  "stock",
] as const;
export type IntegrationEntityType = (typeof INTEGRATION_ENTITY_TYPES)[number];

export const INTEGRATION_QUEUE_STATUSES = [
  "pending",
  "processing",
  "sent",
  "acked",
  "retry",
  "dead_letter",
  "duplicate",
  "stale",
] as const;
export type IntegrationQueueStatus = (typeof INTEGRATION_QUEUE_STATUSES)[number];

export const INTEGRATION_EVENT_TYPES = [
  "order.created",
  "order.status_changed",
  "order.cancelled",
  "order.returned",
  "product.price_changed",
  "product.stock_changed",
  "product.catalog_changed",
  "stock.movement",
] as const;

const uuid = z.string().uuid("Identificador inválido.");
const storeId = z.string().uuid("Loja inválida.").nullable().optional();
const limit = z.number().int().min(1).max(500).default(100);
const offset = z.number().int().min(0).max(100000).default(0);

/** Só o nome da referência (variável de ambiente/cofre), nunca o valor. */
export const secretRefSchema = z
  .string()
  .trim()
  .regex(
    /^[A-Z][A-Z0-9_]{2,127}$/,
    "Referência do segredo deve ser só o nome da variável/cofre (ex.: NEXAPDV_API_SECRET), nunca o valor.",
  );

const SECRET_KEY_NAMES = new Set([
  "password",
  "passwd",
  "secret",
  "clientsecret",
  "token",
  "accesstoken",
  "refreshtoken",
  "apikey",
  "apisecret",
  "authorization",
  "privatekey",
  "credential",
  "credentials",
  "hmacsecret",
  "webhooksecret",
  "sessioncookie",
  "cookie",
]);

/** Há chave de segredo em algum nível do valor? (mesma regra do CHECK da 0012) */
export function hasSecretKeys(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasSecretKeys);
  if (value && typeof value === "object") {
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (SECRET_KEY_NAMES.has(normalized)) return true;
      if (hasSecretKeys(inner)) return true;
    }
  }
  return false;
}

export const integrationAuthoritySchema = z
  .object({
    catalog: z.enum(INTEGRATION_AUTHORITY_VALUES).optional(),
    price: z.enum(INTEGRATION_AUTHORITY_VALUES).optional(),
    promo: z.enum(INTEGRATION_AUTHORITY_VALUES).optional(),
    stock: z.enum(INTEGRATION_AUTHORITY_VALUES).optional(),
    orders: z.enum(INTEGRATION_AUTHORITY_VALUES).optional(),
  })
  .strict();

/**
 * Configuração não-secreta da conexão. Endpoint, loja externa, escopos e
 * tempos — credencial vive fora (secret_ref aponta para ela).
 */
export const integrationConfigSchema = z
  .object({
    endpoint_url: z
      .string()
      .trim()
      .max(500)
      .url("Endpoint inválido.")
      .refine((u) => u.startsWith("https://"), "Endpoint deve ser https.")
      .optional(),
    external_store_id: z.string().trim().min(1).max(200).optional(),
    environment: z.enum(["homologation", "production"]).optional(),
    scopes: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
    poll_interval_seconds: z.number().int().min(30).max(86400).optional(),
    request_timeout_ms: z.number().int().min(1000).max(120000).optional(),
    batch_size: z.number().int().min(1).max(500).optional(),
    file_format: z.enum(["csv", "json", "xml"]).optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .strict()
  .refine((config) => !hasSecretKeys(config), {
    message: "Configuração não pode conter segredo; use secret_ref (só o nome).",
  });

export const saveIntegrationConnectionSchema = z
  .object({
    id: uuid.optional(),
    store_id: storeId,
    name: z.string().trim().min(2, "Informe o nome da conexão.").max(120),
    provider: z.enum(INTEGRATION_PROVIDERS),
    adapter: z.enum(INTEGRATION_ADAPTERS),
    status: z.enum(INTEGRATION_STATUSES).optional(),
    authority: integrationAuthoritySchema.optional(),
    secret_ref: secretRefSchema.nullable().optional(),
    config: integrationConfigSchema.optional(),
    docs_received: z.boolean().optional(),
    credentials_configured: z.boolean().optional(),
    homologated_at: z.string().datetime({ offset: true }).nullable().optional(),
  })
  .strict()
  // 'connected' com portão explicitamente fechado é erro aqui; portão
  // omitido no update preserva o gravado e quem valida o estado final
  // é o servidor (saveIntegrationConnection), além do CHECK da 0012.
  .refine(
    (data) =>
      data.status !== "connected" ||
      (data.homologated_at !== null &&
        data.docs_received !== false &&
        data.credentials_configured !== false),
    {
      message:
        "Conexão só pode ficar 'connected' com homologação registrada, documentação recebida e credencial configurada.",
      path: ["status"],
    },
  )
  .refine(
    (data) =>
      !data.credentials_configured ||
      data.adapter === "file" ||
      data.adapter === "local_agent" ||
      !!data.secret_ref,
    {
      message: "Credencial configurada exige secret_ref (só o nome da variável/cofre).",
      path: ["secret_ref"],
    },
  )
  .refine((data) => !data.homologated_at || new Date(data.homologated_at) <= new Date(), {
    message: "Data de homologação não pode estar no futuro.",
    path: ["homologated_at"],
  });
export type SaveIntegrationConnectionInput = z.output<typeof saveIntegrationConnectionSchema>;

export const getIntegrationOverviewSchema = z.object({ store_id: storeId }).strict();
export type GetIntegrationOverviewInput = z.output<typeof getIntegrationOverviewSchema>;

export const listIntegrationQueueSchema = z
  .object({
    direction: z.enum(["outbox", "inbox"]).default("outbox"),
    connection_id: uuid.optional(),
    status: z.enum(INTEGRATION_QUEUE_STATUSES).optional(),
    entity_type: z.enum(INTEGRATION_ENTITY_TYPES).optional(),
    event_type: z.string().trim().min(3).max(80).optional(),
    limit,
    offset,
  })
  .strict();
export type ListIntegrationQueueInput = z.output<typeof listIntegrationQueueSchema>;

export const listIntegrationLogsSchema = z
  .object({
    connection_id: uuid.optional(),
    level: z.enum(["debug", "info", "warn", "error"]).optional(),
    limit,
    offset,
  })
  .strict();
export type ListIntegrationLogsInput = z.output<typeof listIntegrationLogsSchema>;

export const listIntegrationLinksSchema = z
  .object({
    connection_id: uuid.optional(),
    entity_type: z.enum(INTEGRATION_ENTITY_TYPES).optional(),
    status: z.enum(["ok", "pending", "conflict", "error"]).optional(),
    search: z.string().trim().max(120).optional(),
    limit,
    offset,
  })
  .strict();
export type ListIntegrationLinksInput = z.output<typeof listIntegrationLinksSchema>;

export const listIntegrationDivergencesSchema = z
  .object({
    connection_id: uuid.optional(),
    run_id: uuid.optional(),
    status: z.enum(["open", "resolved", "ignored"]).optional(),
    severity: z.enum(["info", "warn", "error"]).optional(),
    limit,
    offset,
  })
  .strict();
export type ListIntegrationDivergencesInput = z.output<typeof listIntegrationDivergencesSchema>;

export const requeueIntegrationEventSchema = z
  .object({
    id: uuid,
    direction: z.enum(["outbox", "inbox"]).default("outbox"),
    reason: z.string().trim().max(500).optional(),
  })
  .strict();
export type RequeueIntegrationEventInput = z.output<typeof requeueIntegrationEventSchema>;

export const startIntegrationReconciliationSchema = z
  .object({
    connection_id: uuid,
    scope: z.enum(["links", "catalog", "stock", "orders", "full"]).default("links"),
  })
  .strict();
export type StartIntegrationReconciliationInput = z.output<
  typeof startIntegrationReconciliationSchema
>;

export const getIntegrationDiagnosticSchema = z.object({ connection_id: uuid.optional() }).strict();
export type GetIntegrationDiagnosticInput = z.output<typeof getIntegrationDiagnosticSchema>;

// ---------------------------------------------------------------------------
// Helpers puros (painel, admin de produtos e testes leem daqui)
// ---------------------------------------------------------------------------

export interface IntegrationConnectionLike {
  store_id?: string | null;
  status?: string | null;
  authority?: IntegrationAuthority | Record<string, unknown> | null;
  secret_ref?: string | null;
  docs_received?: boolean | null;
  credentials_configured?: boolean | null;
  homologated_at?: string | null;
}

/** Fonte oficial do domínio; ausente ou inválido = 'nexxa' (local). */
export function authorityFor(
  authority: IntegrationConnectionLike["authority"],
  domain: IntegrationDomain,
): IntegrationAuthorityValue {
  const value = authority?.[domain];
  return value === "erp" || value === "shared" ? value : "nexxa";
}

/** O que falta para a conexão poder ficar 'connected' (vazio = pode). */
export function connectionReadiness(connection: IntegrationConnectionLike): string[] {
  const missing: string[] = [];
  if (!connection.docs_received) missing.push("docs_received");
  if (!connection.credentials_configured) missing.push("credentials_configured");
  if (!connection.homologated_at) missing.push("homologated_at");
  return missing;
}

export function canConnect(connection: IntegrationConnectionLike): boolean {
  return connectionReadiness(connection).length === 0;
}

/**
 * Conexão que bloqueia edição local do domínio nesta loja, se houver:
 * existe, não está 'disconnected', vale para a loja (store_id igual ou
 * conexão global) e a fonte oficial do domínio é o ERP. 'shared' não
 * bloqueia (conflito resolve por versão) e 'disconnected' também não
 * (integração desligada não trava o painel).
 */
export function authorityBlock<T extends IntegrationConnectionLike>(
  connections: readonly T[],
  storeId: string | null | undefined,
  domain: IntegrationDomain,
): T | null {
  for (const connection of connections) {
    if (!connection.status || connection.status === "disconnected") continue;
    if (connection.store_id && storeId && connection.store_id !== storeId) continue;
    if (authorityFor(connection.authority, domain) === "erp") return connection;
  }
  return null;
}

/**
 * O erro é "tabela/função da migration 0012 ainda não existe"? Cobre
 * Postgres (42P01/42883) e PostgREST (PGRST202/PGRST205), como na
 * Fase 20 — ausência de migration é estado honesto, não falha genérica.
 */
export function isMissingIntegrationMigrationError(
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
