/**
 * Fase 21 (unidade A) — interfaces de adaptadores de integração.
 *
 * Transportes vendor-independent sobre o núcleo (integration-core.ts):
 * REST com fetch injetado, webhook com assinatura HMAC (WebCrypto),
 * arquivo CSV/XML e agente local outbound (poll/ack). Nenhum adaptador
 * conhece fornecedor concreto: NÃO há endpoint, path, header de
 * autenticação ou formato de nenhum ERP/PDV presumido aqui — path,
 * baseUrl e formato são sempre fornecidos por quem configura, depois de
 * documentação/homologação do fabricante.
 *
 * Segredo nunca mora em configuração: config guarda só o NOME da
 * referência (`secret_ref`); o valor é resolvido no servidor, no momento
 * do uso, por um resolver injetado, e nunca aparece em erro/log/retorno.
 * Sem resolver (ou sem segredo), a operação falha fechada.
 */

import {
  IntegrationError,
  classifyIntegrationError,
  decideQueueTransition,
  isIntegrationDomain,
  isRetryableHttpStatus,
  parseCanonicalFile,
  validateEnvelope,
  type CanonicalRecord,
  type IntegrationDomain,
  type IntegrationEventEnvelope,
  type IntegrationFileFormat,
  type ParseCanonicalResult,
  type QueueDecision,
  type QueueStatus,
  type RetryPolicy,
  type ValidationIssue,
  type ValidationResult,
} from "./integration-core";

export const ADAPTER_KINDS = ["rest", "webhook", "file", "local_agent"] as const;
export type AdapterKind = (typeof ADAPTER_KINDS)[number];

// ---------------------------------------------------------------------------
// Segredo por referência (nome apenas, nunca valor)
// ---------------------------------------------------------------------------

/** Nome da referência do segredo no cofre do servidor. Nunca o valor. */
export type SecretRef = string;

const SECRET_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;

export function validateSecretRef(value: unknown): ValidationResult<SecretRef> {
  if (typeof value !== "string" || !SECRET_REF_PATTERN.test(value.trim())) {
    return {
      ok: false,
      errors: [
        {
          path: "secret_ref",
          code: "invalid_secret_ref",
          message:
            "secret_ref deve ser apenas o nome da referência (letras, números, . _ / -), nunca o valor do segredo.",
        },
      ],
    };
  }
  return { ok: true, value: value.trim() };
}

/** Resolve o valor do segredo no servidor, só no momento do uso. */
export type SecretResolver = (secretRef: SecretRef) => Promise<string | null>;

async function resolveSecretOrThrow(
  secretRef: SecretRef,
  resolver: SecretResolver | undefined,
): Promise<string> {
  const validated = validateSecretRef(secretRef);
  if (!validated.ok) {
    throw new IntegrationError("invalid_config", "secret_ref inválido.", {
      issues: validated.errors,
    });
  }
  if (!resolver) {
    throw new IntegrationError(
      "secret_unavailable",
      "Nenhum resolver de segredo injetado; operação recusada (fail-closed).",
    );
  }
  const secret = await resolver(validated.value);
  if (typeof secret !== "string" || secret.length === 0) {
    // A mensagem cita só o nome da referência, jamais valor algum.
    throw new IntegrationError(
      "secret_unavailable",
      `Segredo não encontrado para a referência ${validated.value}.`,
    );
  }
  return secret;
}

// ---------------------------------------------------------------------------
// Resultado comum de adaptador
// ---------------------------------------------------------------------------

export interface AdapterError {
  code: string;
  message: string;
  retryable: boolean;
  retry_after_ms?: number;
}

export interface AdapterResult<T = unknown> {
  ok: boolean;
  /** Status HTTP quando houve resposta; null em falha de transporte. */
  status: number | null;
  data: T | null;
  error: AdapterError | null;
}

function adapterFailure<T>(status: number | null, error: AdapterError): AdapterResult<T> {
  return { ok: false, status, data: null, error };
}

// ---------------------------------------------------------------------------
// REST — fetch injetado, baseUrl + secret_ref, path sempre explícito
// ---------------------------------------------------------------------------

export interface FetchResponseLike {
  status: number;
  headers?: { get(name: string): string | null };
  text(): Promise<string>;
}

export interface FetchInitLike {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export type FetchLike = (url: string, init: FetchInitLike) => Promise<FetchResponseLike>;

export interface RestAdapterConfig {
  /** Base configurada pela loja/fabricante. Sem default inventado. */
  base_url: string;
  /** Só o nome da referência; o valor vem do resolver injetado. */
  secret_ref?: SecretRef;
  /** Header que recebe a credencial resolvida (padrão: authorization). */
  auth_header?: string;
  /** Esquema prefixado ao valor (padrão: "Bearer"; "" = valor puro). */
  auth_scheme?: string;
  timeout_ms?: number;
  /** Headers fixos NÃO secretos (ex.: x-tenant). Credencial aqui é recusada. */
  headers?: Record<string, string>;
}

const FORBIDDEN_CONFIG_HEADERS = new Set([
  "authorization",
  "cookie",
  "x-api-key",
  "api-key",
  "apikey",
  "x-auth-token",
  "proxy-authorization",
]);

const SECRET_QUERY_PARAMS = new Set([
  "token",
  "access_token",
  "api_key",
  "apikey",
  "secret",
  "password",
  "senha",
  "key",
]);

export function validateRestConfig(config: RestAdapterConfig): ValidationResult<RestAdapterConfig> {
  const errors: ValidationIssue[] = [];
  let url: URL | null = null;
  try {
    url = new URL(config.base_url);
  } catch {
    errors.push({ path: "base_url", code: "invalid_url", message: "base_url inválida." });
  }
  if (url) {
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      errors.push({
        path: "base_url",
        code: "invalid_url",
        message: "base_url deve ser http(s).",
      });
    }
    if (url.username !== "" || url.password !== "") {
      errors.push({
        path: "base_url",
        code: "secret_in_url",
        message: "base_url não pode conter usuário/senha; use secret_ref.",
      });
    }
    for (const param of url.searchParams.keys()) {
      if (SECRET_QUERY_PARAMS.has(param.toLowerCase())) {
        errors.push({
          path: "base_url",
          code: "secret_in_url",
          message: `base_url não pode conter segredo em query (${param}); use secret_ref.`,
        });
      }
    }
  }
  if (config.secret_ref !== undefined) {
    const secretRef = validateSecretRef(config.secret_ref);
    if (!secretRef.ok) errors.push(...secretRef.errors);
  }
  for (const header of Object.keys(config.headers ?? {})) {
    if (FORBIDDEN_CONFIG_HEADERS.has(header.toLowerCase())) {
      errors.push({
        path: `headers.${header}`,
        code: "secret_in_config",
        message: `Header ${header} é credencial e não pode ir na configuração; use secret_ref.`,
      });
    }
  }
  if (
    config.timeout_ms !== undefined &&
    (!Number.isFinite(config.timeout_ms) || config.timeout_ms <= 0)
  ) {
    errors.push({
      path: "timeout_ms",
      code: "invalid_config",
      message: "timeout_ms deve ser positivo.",
    });
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: config };
}

/** Path relativo explícito; URL absoluta e traversal são recusados. */
function resolveRequestUrl(baseUrl: string, path: string): string {
  if (
    typeof path !== "string" ||
    path.trim() === "" ||
    /^[a-z][a-z0-9+.-]*:/i.test(path) ||
    path.startsWith("//") ||
    path.split("/").includes("..")
  ) {
    throw new IntegrationError(
      "invalid_config",
      "path deve ser relativo explícito, sem URL absoluta nem '..'.",
    );
  }
  const base = baseUrl.replace(/\/+$/, "");
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${base}${suffix}`;
}

function parseRetryAfterMs(headerValue: string | null, now: Date): number | undefined {
  if (!headerValue) return undefined;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(headerValue);
  if (!Number.isNaN(date)) return Math.max(0, date - now.getTime());
  return undefined;
}

export interface RestRequestOptions {
  /** Path relativo ao base_url. Obrigatório: nenhum endpoint é presumido. */
  path: string;
  method?: string;
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown;
  idempotency_key?: string;
  event_id?: string;
  sequence?: number;
}

export interface RestAdapter {
  kind: "rest";
  request<T = unknown>(options: RestRequestOptions): Promise<AdapterResult<T>>;
  /** Envia um envelope (POST por padrão) com headers de idempotência. */
  push<T = unknown>(
    envelope: IntegrationEventEnvelope,
    options: { path: string; method?: string },
  ): Promise<AdapterResult<T>>;
  /** Consulta paginada por cursor/since explícitos de quem chama. */
  pull<T = unknown>(options: {
    path: string;
    cursor?: string;
    since?: string;
    limit?: number;
    query?: RestRequestOptions["query"];
  }): Promise<AdapterResult<T>>;
}

export function createRestAdapter(
  config: RestAdapterConfig,
  deps: {
    fetch: FetchLike;
    resolveSecret?: SecretResolver;
    now?: () => Date;
  },
): RestAdapter {
  const validated = validateRestConfig(config);
  if (!validated.ok) {
    throw new IntegrationError("invalid_config", "Configuração REST inválida.", {
      issues: validated.errors,
    });
  }
  if (typeof deps.fetch !== "function") {
    throw new IntegrationError("invalid_config", "fetch injetado é obrigatório.");
  }
  const timeoutMs = config.timeout_ms ?? 15_000;

  async function request<T = unknown>(options: RestRequestOptions): Promise<AdapterResult<T>> {
    const url = new URL(resolveRequestUrl(config.base_url, options.path));
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== null && value !== undefined) url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = {
      accept: "application/json",
      ...(config.headers ?? {}),
    };
    if (config.secret_ref !== undefined) {
      const secret = await resolveSecretOrThrow(config.secret_ref, deps.resolveSecret);
      const scheme = config.auth_scheme ?? "Bearer";
      headers[(config.auth_header ?? "authorization").toLowerCase()] =
        scheme === "" ? secret : `${scheme} ${secret}`;
    }
    if (options.idempotency_key) headers["idempotency-key"] = options.idempotency_key;
    if (options.event_id) headers["x-event-id"] = options.event_id;
    if (options.sequence !== undefined) {
      headers["x-event-sequence"] = String(options.sequence);
    }
    headers["x-integration-version"] = "1";

    const init: FetchInitLike = {
      method: (options.method ?? "GET").toUpperCase(),
      headers,
    };
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }

    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    if (controller) init.signal = controller.signal;

    let response: FetchResponseLike;
    try {
      response = await deps.fetch(url.toString(), init);
    } catch (error) {
      const classified = classifyIntegrationError(error);
      return adapterFailure(null, {
        code: classified.code,
        message: classified.message,
        retryable: classified.retryable,
      });
    } finally {
      if (timer) clearTimeout(timer);
    }

    const text = await response.text().catch(() => "");
    let data: unknown = null;
    if (text.trim() !== "") {
      try {
        data = JSON.parse(text) as unknown;
      } catch {
        data = text.slice(0, 2_000);
      }
    }
    if (response.status >= 200 && response.status < 300) {
      return { ok: true, status: response.status, data: data as T, error: null };
    }
    const retryAfter = parseRetryAfterMs(
      response.headers?.get("retry-after") ?? null,
      deps.now?.() ?? new Date(),
    );
    return adapterFailure(response.status, {
      code: "http_error",
      message: `HTTP ${response.status} do adaptador REST.`,
      retryable: isRetryableHttpStatus(response.status),
      ...(retryAfter !== undefined ? { retry_after_ms: retryAfter } : {}),
    });
  }

  return {
    kind: "rest",
    request,
    push(envelope, options) {
      const validatedEnvelope = validateEnvelope(envelope);
      if (!validatedEnvelope.ok) {
        return Promise.resolve(
          adapterFailure(null, {
            code: "invalid_envelope",
            message: "Envelope inválido; nada foi enviado.",
            retryable: false,
          }),
        );
      }
      return request({
        path: options.path,
        method: options.method ?? "POST",
        body: validatedEnvelope.value,
        idempotency_key: validatedEnvelope.value.idempotency_key,
        event_id: validatedEnvelope.value.event_id,
        sequence: validatedEnvelope.value.sequence,
      });
    },
    pull(options) {
      return request({
        path: options.path,
        method: "GET",
        query: {
          ...options.query,
          ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
          ...(options.since !== undefined ? { since: options.since } : {}),
          ...(options.limit !== undefined ? { limit: options.limit } : {}),
        },
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Webhook — HMAC-SHA256 via WebCrypto, formato t=<unix>,v1=<hex>
// ---------------------------------------------------------------------------

export const WEBHOOK_SIGNATURE_TOLERANCE_SECONDS = 300;

function toHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new IntegrationError(
      "invalid_config",
      "WebCrypto (crypto.subtle) indisponível neste ambiente.",
    );
  }
  const encoder = new TextEncoder();
  const key = await subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await subtle.sign("HMAC", key, encoder.encode(message));
  return toHex(signature);
}

/** Comparação em tempo constante para hex de mesmo comprimento. */
export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function serializeWebhookBody(payload: string | unknown): string {
  return typeof payload === "string" ? payload : JSON.stringify(payload);
}

/**
 * Assina `${timestamp}.${body}` com HMAC-SHA256. O segredo é parâmetro de
 * servidor (resolvido de secret_ref por quem chama), nunca configuração
 * persistida. Retorna o valor do header de assinatura.
 */
export async function signWebhookPayload(
  payload: string | unknown,
  secret: string,
  options: { timestampSeconds?: number; now?: () => Date } = {},
): Promise<{ header: string; timestamp: number; body: string }> {
  if (typeof secret !== "string" || secret.length === 0) {
    throw new IntegrationError("secret_unavailable", "Segredo de webhook ausente.");
  }
  const body = serializeWebhookBody(payload);
  const timestamp =
    options.timestampSeconds ?? Math.floor((options.now?.() ?? new Date()).getTime() / 1000);
  const signature = await hmacSha256Hex(secret, `${timestamp}.${body}`);
  return { header: `t=${timestamp},v1=${signature}`, timestamp, body };
}

export type WebhookVerifyResult =
  { ok: true; timestamp: number } | { ok: false; code: string; message: string };

export async function verifyWebhookSignature(input: {
  body: string;
  signature_header: string | null | undefined;
  secret: string;
  tolerance_seconds?: number;
  now?: () => Date;
}): Promise<WebhookVerifyResult> {
  if (typeof input.secret !== "string" || input.secret.length === 0) {
    return { ok: false, code: "secret_unavailable", message: "Segredo de webhook ausente." };
  }
  if (!input.signature_header) {
    return { ok: false, code: "signature_missing", message: "Header de assinatura ausente." };
  }
  const parts = new Map<string, string>();
  for (const piece of input.signature_header.split(",")) {
    const eq = piece.indexOf("=");
    if (eq > 0) parts.set(piece.slice(0, eq).trim(), piece.slice(eq + 1).trim());
  }
  const timestampRaw = parts.get("t");
  const signature = parts.get("v1");
  const timestamp = timestampRaw === undefined ? NaN : Number(timestampRaw);
  if (!Number.isFinite(timestamp) || !signature || !/^[0-9a-f]+$/i.test(signature)) {
    return { ok: false, code: "signature_malformed", message: "Assinatura malformada." };
  }
  const tolerance = input.tolerance_seconds ?? WEBHOOK_SIGNATURE_TOLERANCE_SECONDS;
  const nowSeconds = Math.floor((input.now?.() ?? new Date()).getTime() / 1000);
  if (Math.abs(nowSeconds - timestamp) > tolerance) {
    return {
      ok: false,
      code: "signature_stale",
      message: "Assinatura fora da janela de tolerância (possível replay).",
    };
  }
  const expected = await hmacSha256Hex(input.secret, `${timestamp}.${input.body}`);
  if (!timingSafeEqualHex(expected, signature.toLowerCase())) {
    return { ok: false, code: "signature_invalid", message: "Assinatura não confere." };
  }
  return { ok: true, timestamp };
}

export interface WebhookAdapter {
  kind: "webhook";
  sign(payload: string | unknown): Promise<{ header: string; timestamp: number; body: string }>;
  verify(input: {
    body: string;
    signature_header: string | null | undefined;
  }): Promise<WebhookVerifyResult>;
  /** Verifica assinatura, faz parse do JSON e valida o envelope. */
  receive(input: {
    body: string;
    signature_header: string | null | undefined;
  }): Promise<ValidationResult<IntegrationEventEnvelope>>;
}

export function createWebhookAdapter(
  config: { secret_ref: SecretRef; tolerance_seconds?: number },
  deps: { resolveSecret?: SecretResolver; now?: () => Date },
): WebhookAdapter {
  const validated = validateSecretRef(config.secret_ref);
  if (!validated.ok) {
    throw new IntegrationError("invalid_config", "secret_ref inválido.", {
      issues: validated.errors,
    });
  }
  const secret = () => resolveSecretOrThrow(config.secret_ref, deps.resolveSecret);
  return {
    kind: "webhook",
    async sign(payload) {
      return signWebhookPayload(payload, await secret(), {
        ...(deps.now ? { now: deps.now } : {}),
      });
    },
    async verify(input) {
      let resolved: string;
      try {
        resolved = await secret();
      } catch (error) {
        const classified = classifyIntegrationError(error);
        return { ok: false, code: classified.code, message: classified.message };
      }
      return verifyWebhookSignature({
        body: input.body,
        signature_header: input.signature_header,
        secret: resolved,
        ...(config.tolerance_seconds !== undefined
          ? { tolerance_seconds: config.tolerance_seconds }
          : {}),
        ...(deps.now ? { now: deps.now } : {}),
      });
    },
    async receive(input) {
      const verification = await this.verify(input);
      if (!verification.ok) {
        return {
          ok: false,
          errors: [{ path: "signature", code: verification.code, message: verification.message }],
        };
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(input.body) as unknown;
      } catch {
        return {
          ok: false,
          errors: [{ path: "body", code: "parse_error", message: "Corpo do webhook não é JSON." }],
        };
      }
      return validateEnvelope(parsed);
    },
  };
}

// ---------------------------------------------------------------------------
// Arquivo CSV/XML
// ---------------------------------------------------------------------------

export interface FileAdapter {
  kind: "file";
  format: IntegrationFileFormat;
  domain: IntegrationDomain;
  parse(text: string): ParseCanonicalResult;
  /** Confere extensão/formato antes do parse; conteúdo continua validado. */
  acceptFile(input: { name: string; content: string }): ParseCanonicalResult;
  serialize(records: readonly CanonicalRecord[]): string;
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  let text = typeof value === "object" ? JSON.stringify(value) : String(value);
  // Neutraliza injeção de fórmula em planilha ao exportar.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function serializeCsv(records: readonly CanonicalRecord[]): string {
  const dataKeys = [...new Set(records.flatMap((record) => Object.keys(record.data)))].sort();
  const headers = ["domain", "external_id", "sku", "ean", "deleted", ...dataKeys];
  const lines = [headers.join(",")];
  for (const record of records) {
    lines.push(
      headers
        .map((header) => {
          if (header === "domain") return csvCell(record.domain);
          if (header === "external_id") return csvCell(record.external_id ?? "");
          if (header === "sku") return csvCell(record.sku ?? "");
          if (header === "ean") return csvCell(record.ean ?? "");
          if (header === "deleted") return csvCell(record.deleted === true ? "true" : "false");
          return csvCell(record.data[header]);
        })
        .join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function xmlField(tag: string, value: unknown, indent: string): string {
  const safeTag = /^[A-Za-z_][\w.-]*$/.test(tag) ? tag : "field";
  if (value === null || value === undefined) return `${indent}<${safeTag}/>`;
  if (Array.isArray(value)) {
    return value.map((item) => xmlField(safeTag, item, indent)).join("\n");
  }
  if (typeof value === "object") {
    const children = Object.entries(value as Record<string, unknown>)
      .map(([key, child]) => xmlField(key, child, `${indent}  `))
      .join("\n");
    return `${indent}<${safeTag}>\n${children}\n${indent}</${safeTag}>`;
  }
  return `${indent}<${safeTag}>${escapeXml(String(value))}</${safeTag}>`;
}

function serializeXml(records: readonly CanonicalRecord[]): string {
  const body = records
    .map((record) => {
      const fields: Record<string, unknown> = {
        domain: record.domain,
        external_id: record.external_id ?? "",
        sku: record.sku ?? "",
        ean: record.ean ?? "",
        deleted: record.deleted === true ? "true" : "false",
        ...record.data,
      };
      const children = Object.entries(fields)
        .map(([key, value]) => xmlField(key, value, "    "))
        .join("\n");
      return `  <record>\n${children}\n  </record>`;
    })
    .join("\n");
  // Sem DOCTYPE/entidades: o arquivo gerado passa no próprio parser seguro.
  return `<?xml version="1.0" encoding="UTF-8"?>\n<records>\n${body}\n</records>\n`;
}

export function createFileAdapter(config: {
  format: IntegrationFileFormat;
  domain: IntegrationDomain;
  record_tag?: string;
  max_bytes?: number;
  max_rows?: number;
}): FileAdapter {
  if (config.format !== "csv" && config.format !== "xml") {
    throw new IntegrationError("invalid_config", "format deve ser csv ou xml.");
  }
  if (!isIntegrationDomain(config.domain)) {
    throw new IntegrationError("invalid_config", "domain inválido.");
  }
  const parse = (text: string): ParseCanonicalResult =>
    parseCanonicalFile(text, config.format, {
      domain: config.domain,
      ...(config.record_tag !== undefined ? { recordTag: config.record_tag } : {}),
      ...(config.max_bytes !== undefined ? { maxBytes: config.max_bytes } : {}),
      ...(config.max_rows !== undefined ? { maxRows: config.max_rows } : {}),
    });
  return {
    kind: "file",
    format: config.format,
    domain: config.domain,
    parse,
    acceptFile(input) {
      const extension = input.name.toLowerCase().split(".").pop();
      if (extension !== config.format) {
        return {
          records: [],
          errors: [],
          fatal: {
            row: null,
            code: "invalid_format",
            message: `Arquivo .${extension ?? "?"} não é ${config.format}.`,
          },
        };
      }
      return parse(input.content);
    },
    serialize(records) {
      return config.format === "csv" ? serializeCsv(records) : serializeXml(records);
    },
  };
}

// ---------------------------------------------------------------------------
// Agente local outbound — contrato poll/ack (agente só conecta para fora)
// ---------------------------------------------------------------------------

/**
 * O agente instalado na loja inicia TODAS as conexões (outbound HTTPS):
 * pede trabalho (poll), aplica localmente no ERP/PDV pela interface do
 * fabricante e confirma (ack). Nenhuma porta de entrada na loja, nenhum
 * banco interno exposto. Aqui vive só o contrato; transporte é injetado.
 */
export interface LocalAgentPollRequest {
  agent_id: string;
  store_id?: string;
  capabilities: IntegrationDomain[];
  cursor?: string;
  limit: number;
  wait_ms: number;
}

export interface LocalAgentPollResponse {
  commands: IntegrationEventEnvelope[];
  next_cursor: string | null;
  poll_after_ms: number;
}

export type LocalAgentAckStatus = "applied" | "duplicate" | "rejected" | "failed";

export interface LocalAgentAck {
  agent_id: string;
  event_id: string;
  idempotency_key: string;
  status: LocalAgentAckStatus;
  sequence?: number;
  error_code?: string;
  message?: string;
  acked_at: string;
}

export const LOCAL_AGENT_MAX_LIMIT = 100;
export const LOCAL_AGENT_MAX_WAIT_MS = 30_000;

export function normalizePollRequest(input: {
  agent_id: string;
  store_id?: string;
  capabilities?: readonly string[];
  cursor?: string;
  limit?: number;
  wait_ms?: number;
}): ValidationResult<LocalAgentPollRequest> {
  const errors: ValidationIssue[] = [];
  if (typeof input.agent_id !== "string" || input.agent_id.trim() === "") {
    errors.push({ path: "agent_id", code: "required", message: "agent_id é obrigatório." });
  }
  const capabilities: IntegrationDomain[] = [];
  for (const capability of input.capabilities ?? []) {
    if (isIntegrationDomain(capability)) {
      if (!capabilities.includes(capability)) capabilities.push(capability);
    } else {
      errors.push({
        path: "capabilities",
        code: "invalid_domain",
        message: `capability inválida: ${String(capability)}`,
      });
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  const clamp = (value: number | undefined, fallback: number, min: number, max: number) =>
    value === undefined || !Number.isFinite(value)
      ? fallback
      : Math.min(max, Math.max(min, Math.floor(value)));
  const request: LocalAgentPollRequest = {
    agent_id: input.agent_id.trim(),
    capabilities,
    limit: clamp(input.limit, 20, 1, LOCAL_AGENT_MAX_LIMIT),
    wait_ms: clamp(input.wait_ms, 0, 0, LOCAL_AGENT_MAX_WAIT_MS),
  };
  if (input.store_id !== undefined && input.store_id.trim() !== "") {
    request.store_id = input.store_id.trim();
  }
  if (input.cursor !== undefined && input.cursor.trim() !== "") {
    request.cursor = input.cursor.trim();
  }
  return { ok: true, value: request };
}

export function buildAck(
  envelope: Pick<IntegrationEventEnvelope, "event_id" | "idempotency_key" | "sequence">,
  input: {
    agent_id: string;
    status: LocalAgentAckStatus;
    error_code?: string;
    message?: string;
    now?: () => Date;
  },
): LocalAgentAck {
  const ack: LocalAgentAck = {
    agent_id: input.agent_id,
    event_id: envelope.event_id,
    idempotency_key: envelope.idempotency_key,
    status: input.status,
    sequence: envelope.sequence,
    acked_at: (input.now?.() ?? new Date()).toISOString(),
  };
  if (input.error_code !== undefined) ack.error_code = input.error_code;
  if (input.message !== undefined) ack.message = input.message;
  return ack;
}

export function validateAck(input: unknown): ValidationResult<LocalAgentAck> {
  const errors: ValidationIssue[] = [];
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return {
      ok: false,
      errors: [{ path: "", code: "not_object", message: "Ack deve ser um objeto." }],
    };
  }
  const record = input as Record<string, unknown>;
  for (const field of ["agent_id", "event_id", "idempotency_key"] as const) {
    if (typeof record[field] !== "string" || (record[field] as string).trim() === "") {
      errors.push({ path: field, code: "required", message: `${field} é obrigatório.` });
    }
  }
  const statuses: LocalAgentAckStatus[] = ["applied", "duplicate", "rejected", "failed"];
  if (!statuses.includes(record["status"] as LocalAgentAckStatus)) {
    errors.push({
      path: "status",
      code: "invalid_status",
      message: `status deve ser um de: ${statuses.join(", ")}.`,
    });
  }
  if (
    record["acked_at"] !== undefined &&
    (typeof record["acked_at"] !== "string" || Number.isNaN(Date.parse(record["acked_at"])))
  ) {
    errors.push({ path: "acked_at", code: "invalid_timestamp", message: "acked_at inválido." });
  }
  if (errors.length > 0) return { ok: false, errors };
  const ack: LocalAgentAck = {
    agent_id: (record["agent_id"] as string).trim(),
    event_id: (record["event_id"] as string).trim(),
    idempotency_key: (record["idempotency_key"] as string).trim(),
    status: record["status"] as LocalAgentAckStatus,
    acked_at:
      typeof record["acked_at"] === "string"
        ? new Date(record["acked_at"]).toISOString()
        : new Date().toISOString(),
  };
  if (typeof record["sequence"] === "number") ack.sequence = record["sequence"];
  if (typeof record["error_code"] === "string") ack.error_code = record["error_code"];
  if (typeof record["message"] === "string") ack.message = record["message"];
  return { ok: true, value: ack };
}

/** Traduz o ack do agente para a decisão da fila do núcleo. */
export function ackToQueueDecision(input: {
  ack: LocalAgentAck;
  status: QueueStatus;
  attempt?: number;
  policy?: Partial<RetryPolicy>;
  now?: Date | string | number;
  jitter?: number | string | ((attempt: number) => number);
}): QueueDecision {
  const outcome =
    input.ack.status === "applied"
      ? "succeeded"
      : input.ack.status === "duplicate"
        ? "duplicate"
        : input.ack.status === "rejected"
          ? "failed_permanent"
          : "failed_retryable";
  return decideQueueTransition({
    status: input.status,
    outcome,
    ...(input.attempt !== undefined ? { attempt: input.attempt } : {}),
    ...(input.policy !== undefined ? { policy: input.policy } : {}),
    ...(input.now !== undefined ? { now: input.now } : {}),
    ...(input.jitter !== undefined ? { jitter: input.jitter } : {}),
  });
}

export interface LocalAgentTransport {
  poll(request: LocalAgentPollRequest): Promise<unknown>;
  ack(ack: LocalAgentAck): Promise<unknown>;
}

export interface LocalAgentAdapter {
  kind: "local_agent";
  /**
   * Um ciclo de poll: valida o pedido, valida cada comando recebido
   * (inválido vira erro do item, não derruba o lote), remove duplicados
   * dentro do lote por idempotency_key e ordena por (entity,
   * external_id, sequence) para aplicação na ordem certa.
   */
  pollOnce(request: Parameters<typeof normalizePollRequest>[0]): Promise<{
    ok: boolean;
    commands: IntegrationEventEnvelope[];
    invalid: Array<{ index: number; errors: ValidationIssue[] }>;
    duplicates_skipped: number;
    next_cursor: string | null;
    poll_after_ms: number;
    error: AdapterError | null;
  }>;
  sendAck(ack: LocalAgentAck): Promise<AdapterResult<unknown>>;
}

export function createLocalAgentAdapter(deps: {
  transport: LocalAgentTransport;
}): LocalAgentAdapter {
  if (typeof deps.transport?.poll !== "function" || typeof deps.transport?.ack !== "function") {
    throw new IntegrationError(
      "invalid_config",
      "Transporte do agente local (poll/ack injetados) é obrigatório.",
    );
  }
  return {
    kind: "local_agent",
    async pollOnce(requestInput) {
      const normalized = normalizePollRequest(requestInput);
      if (!normalized.ok) {
        return {
          ok: false,
          commands: [],
          invalid: [{ index: -1, errors: normalized.errors }],
          duplicates_skipped: 0,
          next_cursor: null,
          poll_after_ms: 0,
          error: {
            code: "invalid_config",
            message: "Pedido de poll inválido.",
            retryable: false,
          },
        };
      }
      let raw: unknown;
      try {
        raw = await deps.transport.poll(normalized.value);
      } catch (error) {
        const classified = classifyIntegrationError(error);
        return {
          ok: false,
          commands: [],
          invalid: [],
          duplicates_skipped: 0,
          next_cursor: normalized.value.cursor ?? null,
          poll_after_ms: 0,
          error: {
            code: classified.code,
            message: classified.message,
            retryable: classified.retryable,
          },
        };
      }
      const response =
        typeof raw === "object" && raw !== null && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
      const rawCommands = Array.isArray(response["commands"]) ? response["commands"] : [];
      const commands: IntegrationEventEnvelope[] = [];
      const invalid: Array<{ index: number; errors: ValidationIssue[] }> = [];
      const seenKeys = new Set<string>();
      let duplicatesSkipped = 0;
      rawCommands.forEach((candidate, index) => {
        const validated = validateEnvelope(candidate);
        if (!validated.ok) {
          invalid.push({ index, errors: validated.errors });
          return;
        }
        if (seenKeys.has(validated.value.idempotency_key)) {
          duplicatesSkipped += 1;
          return;
        }
        seenKeys.add(validated.value.idempotency_key);
        commands.push(validated.value);
      });
      commands.sort((a, b) => {
        if (a.entity !== b.entity) return a.entity < b.entity ? -1 : 1;
        if (a.external_id !== b.external_id) return a.external_id < b.external_id ? -1 : 1;
        return a.sequence - b.sequence;
      });
      const pollAfter =
        typeof response["poll_after_ms"] === "number" && Number.isFinite(response["poll_after_ms"])
          ? Math.min(LOCAL_AGENT_MAX_WAIT_MS, Math.max(0, Math.floor(response["poll_after_ms"])))
          : 0;
      return {
        ok: true,
        commands,
        invalid,
        duplicates_skipped: duplicatesSkipped,
        next_cursor:
          typeof response["next_cursor"] === "string" && response["next_cursor"].trim() !== ""
            ? response["next_cursor"].trim()
            : null,
        poll_after_ms: pollAfter,
        error: null,
      };
    },
    async sendAck(ack) {
      const validated = validateAck(ack);
      if (!validated.ok) {
        return adapterFailure(null, {
          code: "invalid_ack",
          message: "Ack inválido; nada foi enviado.",
          retryable: false,
        });
      }
      try {
        const data = await deps.transport.ack(validated.value);
        return { ok: true, status: null, data, error: null };
      } catch (error) {
        const classified = classifyIntegrationError(error);
        return adapterFailure(null, {
          code: classified.code,
          message: classified.message,
          retryable: classified.retryable,
        });
      }
    },
  };
}
