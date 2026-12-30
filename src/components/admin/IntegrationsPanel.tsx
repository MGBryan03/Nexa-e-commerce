import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Loading } from "@/components/Loading";
import {
  getIntegrationDiagnostic,
  getIntegrationOverview,
  listIntegrationLinks,
  listIntegrationLogs,
  listIntegrationQueue,
  requeueIntegrationEvent,
  saveIntegrationConnection,
  startIntegrationReconciliation,
} from "@/lib/integration.functions";

/**
 * Painel de Integrações (Fase 21) — aba "Integrações" do /admin.
 * Contrato em docs/FASE21-INTEGRACAO-ERP-PDV.md.
 *
 * ESTADO REAL DESTA FASE: NÃO CONECTADO. O SIP não está integrado e
 * nenhum adaptador (REST/webhook/CSV-XML/agente local/NexaPDV) está
 * ativo: esta tela só prepara e exibe a configuração, a fila e os
 * registros que o servidor tiver. Salvar configuração NÃO conecta,
 * NÃO sincroniza e NÃO prova credencial alguma. Ativação só depois de
 * documentação do fabricante + credenciais no cofre do servidor +
 * homologação + autorização explícita (ver o documento da fase).
 *
 * Nada aqui simula sucesso: toda leitura/escrita vai para as server
 * functions de `@/lib/integration.functions` (admin validado no
 * servidor + RLS) e a tela só confirma depois da resposta. Se a
 * migration da Fase 21 ainda não foi aplicada no ambiente, o painel
 * mostra o erro real — sem números, fila ou logs inventados.
 *
 * Segredo: a tela só conhece o NOME da referência (`secret_ref`, ex.:
 * `SIP_API_KEY`). Valor de segredo nunca é pedido, exibido ou salvo
 * aqui; ele vive só no cofre/variável de ambiente do servidor.
 *
 * As respostas são normalizadas de forma tolerante (snake_case/
 * camelCase, `{ items: [...] }` ou lista direta), no mesmo padrão do
 * StockPanel/MediaCenter, para a UI não quebrar se um campo mudar de
 * nome na frente do servidor.
 */

const input = "w-full rounded-md border border-input bg-background px-3 py-2 text-sm";
const btn =
  "rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50";
const btn2 =
  "inline-flex items-center gap-1 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50";
const card = "rounded-xl border border-border bg-card p-4";
const th = "p-2 font-semibold";
const td = "p-2";

// ---------------------------------------------------------------------------
// Tipos locais normalizados
// ---------------------------------------------------------------------------

type Authority = Record<string, string>;

type Connection = {
  id: string | undefined;
  name: string | undefined;
  provider: string;
  adapter: string;
  status: string;
  connected: boolean;
  endpointUrl: string | undefined;
  /** Só o NOME da referência do segredo no servidor; nunca o valor. */
  secretRef: string | undefined;
  authority: Authority;
  lastSyncAt: string | undefined;
  lastError: string | undefined;
  docsReceived: boolean | undefined;
  credentialsConfigured: boolean | undefined;
  homologatedAt: string | undefined;
};

type Overview = {
  migrationApplied: boolean;
  message: string | undefined;
  connection: Connection;
  linkedProducts: number | undefined;
  unlinkedProducts: number | undefined;
  divergences: number | undefined;
  pendingOrders: number | undefined;
  queuePending: number | undefined;
  queueFailed: number | undefined;
  queueDeadLetter: number | undefined;
  logs: LogEntry[];
  diagnostics: { label: string; value: string }[];
};

type QueueEvent = {
  id: string;
  direction: string | undefined;
  entity: string | undefined;
  eventType: string | undefined;
  status: string;
  attempts: number | undefined;
  nextRetryAt: string | undefined;
  lastError: string | undefined;
  externalRef: string | undefined;
  createdAt: string | undefined;
  updatedAt: string | undefined;
};

type LogEntry = {
  id: string;
  at: string | undefined;
  level: string | undefined;
  message: string;
};

// ---------------------------------------------------------------------------
// Normalização tolerante das respostas do servidor
// ---------------------------------------------------------------------------

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === "object" ? (v as Rec) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v)
    ? v
    : typeof v === "string" && v.trim() && Number.isFinite(Number(v.replace(",", ".")))
      ? Number(v.replace(",", "."))
      : undefined;
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function pickList(raw: unknown, keys: string[]): unknown[] {
  if (Array.isArray(raw)) return raw;
  const r = rec(raw);
  for (const k of keys) if (Array.isArray(r[k])) return r[k] as unknown[];
  return [];
}

const errText = (e: unknown): string =>
  e instanceof Error ? e.message : typeof e === "string" ? e : "Erro inesperado.";

const looksUnavailable = (msg: string) =>
  /relation|table|does not exist|schema cache|42P01|PGRST|not found|migration|integra|indispon/i.test(
    msg,
  );

// Domínios/autoridade/provider/adapter espelham os schemas
// (@/lib/integration-schemas, .strict()) e os CHECKs da migration
// 0012 — a UI não inventa valor nem campo que o servidor recusaria.
const DOMAINS = [
  ["catalog", "Catálogo (produtos/categorias)"],
  ["price", "Preços"],
  ["promo", "Promoções"],
  ["stock", "Estoque físico"],
  ["orders", "Pedidos"],
] as const;

/**
 * Sugestão inicial para conexão nova. Domínio ausente no servidor vale
 * "nexxa" (padrão local da migration); conexão existente mostra o que
 * está gravado, sem trocar em silêncio.
 */
const SUGGESTED_AUTHORITY: Record<string, string> = {
  catalog: "erp",
  price: "erp",
  promo: "nexxa",
  stock: "erp",
  orders: "nexxa",
};

const AUTHORITY_OPTIONS = [
  ["erp", "ERP/PDV externo é a fonte oficial"],
  ["nexxa", "Este e-commerce (Mercado Matos) é a fonte oficial"],
  ["shared", "Compartilhado (versão + fila de divergência)"],
] as const;

const PROVIDER_OPTIONS = [
  ["sip", "SIP (aguardando documentação do fabricante)"],
  ["nexapdv", "NexaPDV (adaptador futuro, sem oficial)"],
  ["generic_erp", "Outro ERP (a definir)"],
  ["generic_pdv", "Outro PDV (a definir)"],
] as const;

const ADAPTER_OPTIONS = [
  ["rest", "API REST (polling + escrita server-to-server)"],
  ["webhook", "Webhooks assinados (+ polling de reconciliação)"],
  ["file", "Arquivo CSV/XML (importação/exportação)"],
  ["local_agent", "Agente local outbound (rede da loja)"],
] as const;

const PROVIDER_LABEL: Record<string, string> = Object.fromEntries(PROVIDER_OPTIONS);
const ADAPTER_LABEL: Record<string, string> = Object.fromEntries(ADAPTER_OPTIONS);
const AUTHORITY_LABEL: Record<string, string> = Object.fromEntries(AUTHORITY_OPTIONS);
const DOMAIN_LABEL: Record<string, string> = Object.fromEntries(DOMAINS);

const STATUS_LABEL: Record<string, string> = {
  disconnected: "Não conectado",
  not_connected: "Não conectado",
  unconfigured: "Não configurado",
  configured: "Configurado (não conectado)",
  pending: "Pendente",
  queued: "Na fila",
  processing: "Processando",
  retry: "Aguardando nova tentativa",
  retrying: "Aguardando nova tentativa",
  failed: "Falhou",
  error: "Erro",
  dead_letter: "DLQ (falha definitiva)",
  dead: "DLQ (falha definitiva)",
  done: "Concluído",
  processed: "Processado",
  delivered: "Entregue",
  acked: "Confirmado (ack)",
  connected: "Conectado",
  active: "Ativo",
  disabled: "Desativado",
  paused: "Pausado",
  homologation: "Em homologação (não conectado)",
  sent: "Enviado (aguardando ack)",
  duplicate: "Duplicado (ack sem efeito)",
  stale: "Fora de ordem/velho (ack sem efeito)",
  completed: "Concluído",
};

const isDeadLetter = (status: string) => ["dead_letter", "dead", "dlq"].includes(status);
const isFailed = (status: string) =>
  ["failed", "error", "retry", "retrying"].includes(status) || isDeadLetter(status);

function normalizeAuthority(raw: unknown): Authority {
  const r = rec(raw);
  const out: Authority = {};
  for (const [domain] of DOMAINS) {
    const v = str(r[domain]) ?? str(r[`${domain}_authority`]) ?? str(r[`${domain}Authority`]);
    if (v) out[domain] = v;
  }
  // Domínios extras que o servidor conheça aparecem como vieram.
  for (const [k, v] of Object.entries(r)) if (typeof v === "string" && !(k in out)) out[k] = v;
  return out;
}

function normalizeLog(raw: unknown, i: number): LogEntry {
  const r = rec(raw);
  return {
    id: str(r["id"]) ?? `log-${i}`,
    at: str(r["created_at"]) ?? str(r["createdAt"]) ?? str(r["occurred_at"]) ?? str(r["at"]),
    level: str(r["level"]) ?? str(r["severity"]) ?? str(r["status"]),
    message:
      str(r["message"]) ?? str(r["event"]) ?? str(r["event_type"]) ?? str(r["description"]) ?? "—",
  };
}

function normalizeDiagnostics(raw: unknown): { label: string; value: string }[] {
  if (Array.isArray(raw))
    return raw.map((item, i) => {
      const r = rec(item);
      return {
        label: str(r["label"]) ?? str(r["name"]) ?? str(r["check"]) ?? `Item ${i + 1}`,
        value:
          str(r["value"]) ??
          str(r["status"]) ??
          str(r["message"]) ??
          (r["ok"] === true ? "OK" : r["ok"] === false ? "Falhou" : "—"),
      };
    });
  return Object.entries(rec(raw))
    .filter(([, v]) => ["string", "number", "boolean"].includes(typeof v))
    .map(([k, v]) => ({ label: k, value: String(v) }));
}

function normalizeOverview(raw: unknown): Overview {
  const top = rec(raw);
  const conn = rec(
    top["connection"] ?? arr(top["connections"])[0] ?? top["integration"] ?? top["settings"] ?? top,
  );
  const connConfig = rec(conn["config"]);
  const counts = rec(top["counts"] ?? top["summary"] ?? top["stats"] ?? top);
  const queueCounts = rec(top["queue"]);
  const sideCount = (side: string, statuses: string[]) =>
    statuses.reduce((sum, st) => sum + (num(rec(queueCounts[side])[st]) ?? 0), 0);
  const hasQueueCounts = Object.keys(queueCounts).length > 0;
  const status =
    str(conn["status"]) ??
    str(top["status"]) ??
    (conn["connected"] === true ? "connected" : "disconnected");
  return {
    migrationApplied: top["migration_applied"] !== false,
    message: str(top["message"]),
    connection: {
      id: str(conn["id"]) ?? str(conn["connection_id"]),
      name: str(conn["name"]),
      provider: str(conn["provider"]) ?? "sip",
      adapter: str(conn["adapter"]) ?? str(conn["adapter_type"]) ?? "rest",
      status,
      connected: conn["connected"] === true || status === "connected",
      endpointUrl:
        str(connConfig["endpoint_url"]) ?? str(conn["endpoint_url"]) ?? str(conn["base_url"]),
      // Só o nome da referência; se o servidor um dia mandar valor, ele
      // NÃO é lido nem exibido aqui.
      secretRef: str(conn["secret_ref"]) ?? str(conn["secretRef"]) ?? str(conn["secret_name"]),
      authority: normalizeAuthority(
        conn["authority"] ?? conn["authorities"] ?? conn["source_of_truth"] ?? top["authority"],
      ),
      lastSyncAt:
        str(conn["last_sync_at"]) ??
        str(conn["lastSyncAt"]) ??
        str(top["last_sync_at"]) ??
        str(top["lastSyncAt"]),
      lastError: str(conn["last_error"]) ?? str(top["last_error"]),
      docsReceived: typeof conn["docs_received"] === "boolean" ? conn["docs_received"] : undefined,
      credentialsConfigured:
        typeof conn["credentials_configured"] === "boolean"
          ? conn["credentials_configured"]
          : undefined,
      homologatedAt: str(conn["homologated_at"]) ?? str(conn["homologatedAt"]),
    },
    linkedProducts:
      num(counts["linked_products"]) ?? num(counts["linkedProducts"]) ?? num(counts["linked"]),
    unlinkedProducts:
      num(counts["unlinked_products"]) ??
      num(counts["unlinkedProducts"]) ??
      num(counts["unlinked"]),
    divergences:
      num(top["open_divergences"]) ??
      num(counts["divergences"]) ??
      num(counts["divergent"]) ??
      num(counts["conflicts"]),
    pendingOrders:
      num(counts["pending_orders"]) ??
      num(counts["pendingOrders"]) ??
      num(counts["orders_pending"]),
    queuePending: hasQueueCounts
      ? sideCount("outbox", ["pending", "processing"]) +
        sideCount("inbox", ["pending", "processing"])
      : (num(counts["queue_pending"]) ?? num(counts["pending_events"])),
    queueFailed: hasQueueCounts
      ? sideCount("outbox", ["retry"]) + sideCount("inbox", ["retry"])
      : num(counts["queue_failed"]),
    queueDeadLetter: hasQueueCounts
      ? sideCount("outbox", ["dead_letter"]) + sideCount("inbox", ["dead_letter"])
      : (num(counts["queue_dead_letter"]) ?? num(counts["dlq"])),
    logs: pickList(top, ["logs", "recent_logs", "recentLogs", "events"]).map(normalizeLog),
    diagnostics: normalizeDiagnostics(
      top["diagnostics"] ?? top["diagnostic"] ?? conn["diagnostics"],
    ),
  };
}

function normalizeQueueEvent(raw: unknown, i: number): QueueEvent {
  const r = rec(raw);
  return {
    id: str(r["id"]) ?? str(r["event_id"]) ?? str(r["eventId"]) ?? `evt-${i}`,
    direction: str(r["direction"]),
    entity: str(r["entity"]) ?? str(r["entity_type"]) ?? str(r["aggregate_type"]),
    eventType: str(r["event_type"]) ?? str(r["eventType"]) ?? str(r["type"]),
    status: str(r["status"]) ?? "pending",
    attempts: num(r["attempts"]) ?? num(r["attempt_count"]) ?? num(r["retries"]),
    nextRetryAt: str(r["next_attempt_at"]) ?? str(r["next_retry_at"]) ?? str(r["available_at"]),
    lastError: str(r["last_error"]) ?? str(r["error"]) ?? str(r["error_message"]),
    externalRef: str(r["external_ref"]) ?? str(r["event_id"]) ?? str(r["external_id"]),
    createdAt: str(r["created_at"]) ?? str(r["createdAt"]),
    updatedAt: str(r["updated_at"]) ?? str(r["updatedAt"]),
  };
}

// ---------------------------------------------------------------------------
// Helpers de tela
// ---------------------------------------------------------------------------

const fmtDateTime = (iso: string | undefined) => {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString("pt-BR");
};

const fmtCount = (n: number | undefined) =>
  n == null ? "—" : n.toLocaleString("pt-BR", { maximumFractionDigits: 0 });

type ServerCall = (arg?: { data: unknown }) => Promise<unknown>;
type Notice = { kind: "ok" | "err"; text: string } | null;
type QueueFilter = "all" | "pending" | "failed" | "dead_letter" | "done";

/** Nome de referência de segredo: identificador, nunca o valor. */
const SECRET_REF_PATTERN = /^[A-Z][A-Z0-9_]{2,127}$/;

// ---------------------------------------------------------------------------
// Componente principal
// ---------------------------------------------------------------------------

export function IntegrationsPanel({ initialFocus: _initialFocus }: { initialFocus?: string } = {}) {
  const qc = useQueryClient();
  // Chamadas via useServerFn (mesmo padrão do /admin e do StockPanel). O
  // cast desacopla a UI do formato exato do validador de cada função; os
  // payloads levam os campos canônicos (os schemas do admin descartam
  // campos desconhecidos).
  const callOverview = useServerFn(getIntegrationOverview) as unknown as ServerCall;
  const callSave = useServerFn(saveIntegrationConnection) as unknown as ServerCall;
  const callQueue = useServerFn(listIntegrationQueue) as unknown as ServerCall;
  const callRequeue = useServerFn(requeueIntegrationEvent) as unknown as ServerCall;
  const callReconcile = useServerFn(startIntegrationReconciliation) as unknown as ServerCall;
  const callLogs = useServerFn(listIntegrationLogs) as unknown as ServerCall;
  const callLinks = useServerFn(listIntegrationLinks) as unknown as ServerCall;
  const callDiagnostic = useServerFn(getIntegrationDiagnostic) as unknown as ServerCall;

  const [notice, setNotice] = useState<Notice>(null);
  const [queueFilter, setQueueFilter] = useState<QueueFilter>("all");

  const overview = useQuery({
    queryKey: ["admin", "integration", "overview"],
    queryFn: async () => normalizeOverview(await callOverview({ data: {} })),
    retry: false,
  });
  const queue = useQuery({
    queryKey: ["admin", "integration", "queue"],
    queryFn: async () => {
      const sides = await Promise.allSettled(
        (["outbox", "inbox"] as const).map(async (direction): Promise<QueueEvent[]> =>
          pickList(await callQueue({ data: { direction, limit: 200 } }), [
            "items",
            "rows",
            "events",
            "queue",
            "data",
          ]).map((raw, i) => {
            const event = normalizeQueueEvent(raw, i);
            return { ...event, direction: event.direction ?? direction };
          }),
        ),
      );
      const ok = sides.filter(
        (r): r is PromiseFulfilledResult<QueueEvent[]> => r.status === "fulfilled",
      );
      if (!ok.length) throw (sides[0] as PromiseRejectedResult).reason;
      return ok.flatMap((r) => r.value);
    },
    enabled: overview.isSuccess,
    retry: false,
  });

  const migrationOk = overview.data?.migrationApplied === true;
  const logsQuery = useQuery({
    queryKey: ["admin", "integration", "logs"],
    queryFn: async () =>
      pickList(await callLogs({ data: { limit: 50 } }), ["items", "rows", "logs", "data"]).map(
        normalizeLog,
      ),
    enabled: migrationOk,
    retry: false,
  });
  const linksQuery = useQuery({
    queryKey: ["admin", "integration", "links"],
    queryFn: async () => {
      const raw = await callLinks({ data: { entity_type: "product", limit: 1 } });
      return num(rec(raw)["total"]) ?? pickList(raw, ["items", "rows", "data"]).length;
    },
    enabled: migrationOk,
    retry: false,
  });
  const diagnosticQuery = useQuery({
    queryKey: ["admin", "integration", "diagnostic"],
    queryFn: async () => {
      const raw = rec(await callDiagnostic({ data: {} }));
      const first = rec(arr(raw["connections"])[0]);
      return arr(first["checks"]).map((check, i) => {
        const c = rec(check);
        return {
          label: str(c["key"]) ?? `Verificação ${i + 1}`,
          value: `${str(c["status"]) ?? "—"} — ${str(c["message"]) ?? "—"}`,
        };
      });
    },
    enabled: migrationOk,
    retry: false,
  });

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["admin", "integration"] });
  };
  const fail = (e: unknown) => setNotice({ kind: "err", text: errText(e) });
  const done = (text: string) => {
    setNotice({ kind: "ok", text });
    refresh();
  };

  // --- configuração (preparatória: salvar NÃO conecta) ----------------------
  const conn = overview.data?.connection;
  const [connName, setConnName] = useState("Integração ERP/PDV");
  const [provider, setProvider] = useState("sip");
  const [adapter, setAdapter] = useState("rest");
  const [endpointUrl, setEndpointUrl] = useState("");
  const [secretRef, setSecretRef] = useState("");
  const [authority, setAuthority] = useState<Authority>({});
  const connKey = conn ? JSON.stringify(conn) : "";
  useEffect(() => {
    if (!conn) return;
    setConnName(conn.name ?? "Integração ERP/PDV");
    setProvider(conn.provider);
    setAdapter(conn.adapter);
    setEndpointUrl(conn.endpointUrl ?? "");
    setSecretRef(conn.secretRef ?? "");
    setAuthority(
      Object.fromEntries(
        DOMAINS.map(([d]) => [
          d,
          conn.authority[d] ?? (conn.id ? "nexxa" : (SUGGESTED_AUTHORITY[d] ?? "nexxa")),
        ]),
      ),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connKey]);

  const saveMutation = useMutation({
    mutationFn: (payload: Rec) => callSave({ data: payload }),
    onSuccess: () =>
      done(
        "Configuração salva no servidor. Isso NÃO conecta nem sincroniza: a integração segue NÃO CONECTADA até documentação, credenciais, homologação e autorização.",
      ),
    onError: fail,
  });
  const submitSave = () => {
    const ref = secretRef.trim();
    if (ref && !SECRET_REF_PATTERN.test(ref))
      return setNotice({
        kind: "err",
        text: "secret_ref deve ser só o NOME da referência no servidor, em maiúsculas (ex.: SIP_API_KEY) — nunca cole o valor do segredo aqui.",
      });
    const endpoint = endpointUrl.trim();
    if (endpoint && !/^https:\/\//i.test(endpoint))
      return setNotice({
        kind: "err",
        text: "Endpoint deve ser https:// (ou vazio). Banco interno do ERP/PDV nunca é exposto à internet.",
      });
    if (
      !window.confirm(
        "Salvar esta configuração? Ela é apenas preparatória: nada é conectado, testado ou sincronizado com esta ação.",
      )
    )
      return;
    if (connName.trim().length < 2)
      return setNotice({
        kind: "err",
        text: "Informe um nome para a conexão (mínimo 2 caracteres).",
      });
    saveMutation.mutate({
      ...(conn?.id ? { id: conn.id } : {}),
      name: connName.trim(),
      provider,
      adapter,
      config: endpoint ? { endpoint_url: endpoint } : {},
      secret_ref: ref || null,
      // Preserva estado/portões gravados: salvar configuração não
      // homologa, não conecta e também não apaga homologação anterior.
      ...(conn?.id
        ? {
            status: conn.status,
            docs_received: conn.docsReceived ?? false,
            credentials_configured: conn.credentialsConfigured ?? false,
            homologated_at: conn.homologatedAt ?? null,
          }
        : {}),
      authority: Object.fromEntries(
        DOMAINS.map(([d]) => [d, authority[d] ?? SUGGESTED_AUTHORITY[d] ?? "nexxa"]),
      ),
    });
  };

  // --- reprocesso manual e reconciliação ------------------------------------
  const requeueMutation = useMutation({
    mutationFn: (event: QueueEvent) =>
      callRequeue({
        data: {
          id: event.id,
          direction: event.direction === "inbox" ? "inbox" : "outbox",
          reason: "Reprocesso manual pelo painel de Integrações",
        },
      }),
    onSuccess: () =>
      done(
        "Evento recolocado na fila pelo servidor. Sem conexão ativa, ele aguarda — não foi entregue.",
      ),
    onError: fail,
  });
  const [reconcileScope, setReconcileScope] = useState("links");
  const reconcileMutation = useMutation({
    mutationFn: () => callReconcile({ data: { connection_id: conn?.id, scope: reconcileScope } }),
    onSuccess: (raw) => {
      const r = rec(raw);
      const runId = str(r["run_id"]) ?? str(r["id"]) ?? str(rec(r["run"])["id"]);
      const checked = num(r["checked_products"]) ?? num(r["checked_links"]);
      done(
        `Reconciliação registrada pelo servidor${runId ? ` (execução ${runId})` : ""}` +
          `${checked != null ? `: ${checked} item(ns) conferido(s) localmente` : ""}. ` +
          (r["external_snapshot_received"] === true
            ? "Snapshot externo recebido; confira divergências e logs."
            : "Nenhum snapshot do ERP/PDV foi recebido (sem conexão ativa, nada foi comparado com o sistema externo)."),
      );
    },
    onError: fail,
  });
  const submitReconcile = () => {
    if (!conn?.id)
      return setNotice({
        kind: "err",
        text: "Salve a configuração primeiro: a reconciliação é por conexão e ainda não há conexão registrada no servidor.",
      });
    if (
      !window.confirm(
        "Solicitar reconciliação ao servidor? Com a integração NÃO CONECTADA, o servidor pode recusar ou apenas registrar a solicitação — nenhuma divergência é corrigida sem fonte oficial conectada e homologada.",
      )
    )
      return;
    reconcileMutation.mutate();
  };

  const events = useMemo(() => queue.data ?? [], [queue.data]);
  const filteredEvents = useMemo(
    () =>
      events.filter((e) => {
        if (queueFilter === "pending")
          return ["pending", "queued", "processing", "retry", "retrying"].includes(e.status);
        if (queueFilter === "failed") return isFailed(e.status) && !isDeadLetter(e.status);
        if (queueFilter === "dead_letter") return isDeadLetter(e.status);
        if (queueFilter === "done")
          return [
            "done",
            "processed",
            "delivered",
            "acked",
            "completed",
            "duplicate",
            "stale",
          ].includes(e.status);
        return true;
      }),
    [events, queueFilter],
  );

  const busy = saveMutation.isPending || requeueMutation.isPending || reconcileMutation.isPending;

  const field = (id: string, label: string, el: React.ReactNode, help?: string) => (
    <div>
      <label className="block text-sm" htmlFor={id}>
        <span className="mb-1 block font-medium">{label}</span>
        {el}
      </label>
      {help && <p className="mt-1 text-xs text-muted-foreground">{help}</p>}
    </div>
  );

  // Banner honesto e permanente desta fase: aparece mesmo se a leitura
  // falhar (migration ausente) e mesmo com configuração salva.
  const banner = (
    <div role="alert" className="rounded-xl border border-destructive/50 bg-destructive/10 p-4">
      <p className="text-base font-bold text-destructive">NÃO CONECTADO — SIP não integrado</p>
      <p className="mt-1 text-sm">
        Nenhum ERP/PDV está conectado a esta loja: não há sincronização de catálogo, preço, estoque
        ou pedidos acontecendo, e nenhum número desta tela vem do SIP. Esta aba só prepara a
        configuração e mostra fila/logs do servidor. Ligar de verdade exige, nesta ordem:
        documentação do fabricante, credenciais no cofre do servidor, homologação e autorização
        explícita — ver <code>docs/FASE21-INTEGRACAO-ERP-PDV.md</code>.
      </p>
    </div>
  );

  if (overview.isLoading)
    return (
      <div className="space-y-6">
        {banner}
        <Loading label="Carregando integrações..." />
      </div>
    );

  if (overview.isError) {
    const msg = errText(overview.error);
    return (
      <div className="space-y-6">
        {banner}
        <div className={`${card} space-y-3`} role="alert">
          <h2 className="font-semibold">Integrações indisponíveis neste ambiente</h2>
          <p className="text-sm text-muted-foreground">
            {looksUnavailable(msg)
              ? "Provável migration da Fase 21 ainda não aplicada (conexão, fila, vínculos e logs de integração). Nada é simulado aqui: aplique a migration em ambiente identificado, com backup e homologação, e recarregue. Mesmo aplicada, a integração nasce NÃO CONECTADA."
              : "Não foi possível carregar as integrações. Nenhum status, número ou log é exibido sem confirmação do servidor."}
          </p>
          <p className="text-sm text-destructive">{msg}</p>
          <button type="button" className={btn2} onClick={() => void overview.refetch()}>
            Tentar de novo
          </button>
        </div>
      </div>
    );
  }

  const data = overview.data;
  if (!data || !conn) return null;

  if (!data.migrationApplied) {
    return (
      <div className="space-y-6">
        {banner}
        <div className={`${card} space-y-3`} role="alert">
          <h2 className="font-semibold">Migration da Fase 21 ainda não aplicada</h2>
          <p className="text-sm text-muted-foreground">
            {data.message ??
              "O módulo de integração requer a migration 0012, ainda não aplicada neste ambiente."}{" "}
            Nada é simulado aqui: aplique a migration em ambiente identificado, com backup e
            homologação, e recarregue. Mesmo aplicada, a integração nasce NÃO CONECTADA.
          </p>
          <button type="button" className={btn2} onClick={() => void overview.refetch()}>
            Tentar de novo
          </button>
        </div>
      </div>
    );
  }

  const stat = (label: string, value: string, hint?: string) => (
    <div className={card}>
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-xl font-bold">{value}</p>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );

  // Diagnóstico derivado só do que o servidor retornou (sem inventar
  // teste de conexão: nenhum ping é feito por esta tela).
  const derivedDiagnostics: { label: string; value: string }[] = [
    {
      label: "Conexão com ERP/PDV",
      value: conn.connected
        ? "Servidor reporta conectado — conferir homologação/autorização antes de confiar"
        : "Não conectado (estado esperado nesta fase)",
    },
    {
      label: "Provider configurado",
      value: PROVIDER_LABEL[conn.provider] ?? conn.provider,
    },
    { label: "Adaptador configurado", value: ADAPTER_LABEL[conn.adapter] ?? conn.adapter },
    {
      label: "Referência de segredo (nome)",
      value: conn.secretRef ?? "não informada — valor nunca aparece nesta tela",
    },
    {
      label: "Última sincronização",
      value: conn.lastSyncAt ? fmtDateTime(conn.lastSyncAt) : "nenhuma registrada",
    },
    ...(conn.lastError ? [{ label: "Último erro registrado", value: conn.lastError }] : []),
    {
      label: "Portões de ativação (servidor)",
      value:
        `documentação ${conn.docsReceived ? "recebida" : "pendente"} · ` +
        `credenciais ${conn.credentialsConfigured ? "configuradas no servidor" : "pendentes"} · ` +
        `homologação ${conn.homologatedAt ? fmtDateTime(conn.homologatedAt) : "pendente"}`,
    },
  ];

  return (
    <div className="space-y-6">
      {banner}

      <div>
        <h2 className="text-lg font-semibold">Integração ERP/PDV</h2>
        <p className="text-sm text-muted-foreground">
          Status, vínculos, fila e logs vêm do servidor. Configuração salva não é conexão: enquanto
          o banner acima estiver aqui, catálogo, preço, estoque e pedidos seguem operando só neste
          e-commerce.
        </p>
      </div>

      {notice && (
        <p
          role={notice.kind === "err" ? "alert" : "status"}
          aria-live="polite"
          className={`rounded-lg border p-3 text-sm ${
            notice.kind === "err"
              ? "border-destructive/40 text-destructive"
              : "border-border bg-muted/60"
          }`}
        >
          {notice.text}
        </p>
      )}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {stat(
          "Status",
          STATUS_LABEL[conn.status] ?? conn.status,
          `${PROVIDER_LABEL[conn.provider] ?? conn.provider} · ${ADAPTER_LABEL[conn.adapter] ?? conn.adapter}`,
        )}
        {stat(
          "Última sincronização",
          conn.lastSyncAt ? fmtDateTime(conn.lastSyncAt) : "Nunca",
          conn.lastSyncAt ? undefined : "nenhuma sync registrada",
        )}
        {stat(
          "Produtos vinculados",
          fmtCount(linksQuery.data ?? data.linkedProducts),
          data.unlinkedProducts != null
            ? `${fmtCount(data.unlinkedProducts)} sem vínculo`
            : "vínculo = external_id/SKU/EAN casado",
        )}
        {stat("Divergências", fmtCount(data.divergences), "aguardando reconciliação/decisão")}
        {stat(
          "Pedidos pendentes de envio",
          fmtCount(
            data.pendingOrders ??
              events.filter(
                (e) =>
                  e.direction !== "inbox" &&
                  (e.eventType ?? "").startsWith("order.") &&
                  ["pending", "processing", "retry"].includes(e.status),
              ).length,
          ),
          "eventos de pedido aguardando na fila de saída",
        )}
        {stat("Fila pendente", fmtCount(data.queuePending), "eventos aguardando processamento")}
        {stat("Falhas na fila", fmtCount(data.queueFailed), "com nova tentativa ou erro")}
        {stat("DLQ", fmtCount(data.queueDeadLetter), "falha definitiva: reprocesso manual")}
      </div>

      {/* Configuração preparatória */}
      <section className={`${card} space-y-3`} aria-labelledby="integration-config">
        <h3 id="integration-config" className="font-semibold">
          Configuração da conexão (preparatória)
        </h3>
        <p className="text-sm text-muted-foreground">
          Provider, adaptador e fonte oficial por domínio ficam registrados para a homologação
          futura. Salvar não testa credencial, não chama o ERP/PDV e não ativa sincronização.
        </p>
        <div className="grid gap-3 md:grid-cols-2">
          {field(
            "integration-name",
            "Nome da conexão",
            <input
              id="integration-name"
              className={input}
              value={connName}
              onChange={(e) => setConnName(e.target.value)}
              placeholder="Ex.: SIP da loja"
            />,
          )}
          {field(
            "integration-provider",
            "Provider (ERP/PDV)",
            <select
              id="integration-provider"
              className={input}
              value={provider}
              onChange={(e) => setProvider(e.target.value)}
            >
              {PROVIDER_OPTIONS.map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>,
          )}
          {field(
            "integration-adapter",
            "Adaptador",
            <select
              id="integration-adapter"
              className={input}
              value={adapter}
              onChange={(e) => setAdapter(e.target.value)}
            >
              {ADAPTER_OPTIONS.map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>,
            "REST, webhook, arquivo CSV/XML ou agente local outbound — a escolha depende da documentação do fabricante.",
          )}
          {field(
            "integration-endpoint",
            "Endpoint (https, opcional)",
            <input
              id="integration-endpoint"
              className={input}
              inputMode="url"
              value={endpointUrl}
              onChange={(e) => setEndpointUrl(e.target.value)}
              placeholder="https://… (vazio até haver documentação)"
            />,
            "Nunca aponte para o banco interno do ERP/PDV: ele não é exposto à internet.",
          )}
          {field(
            "integration-secret-ref",
            "secret_ref (nome da referência no servidor)",
            <input
              id="integration-secret-ref"
              className={input}
              value={secretRef}
              onChange={(e) => setSecretRef(e.target.value)}
              placeholder="Ex.: SIP_API_KEY"
              autoComplete="off"
            />,
            "Só o NOME. O valor do segredo vive no cofre/variável do servidor e nunca é digitado, exibido ou salvo nesta tela.",
          )}
        </div>
        <fieldset className="space-y-3 rounded-lg border border-border p-3">
          <legend className="px-2 text-sm font-semibold">Fonte oficial por domínio</legend>
          <p className="text-xs text-muted-foreground">
            Quem manda em cada domínio quando a integração for ativada. O lado que não é fonte
            oficial não sobrescreve o outro; estoque, em especial, nunca sincroniza por saldo solto
            (ver Fase 20).
          </p>
          <div className="grid gap-3 md:grid-cols-2">
            {DOMAINS.map(([domain, label]) =>
              field(
                `integration-authority-${domain}`,
                label,
                <select
                  id={`integration-authority-${domain}`}
                  className={input}
                  value={authority[domain] ?? SUGGESTED_AUTHORITY[domain] ?? "nexxa"}
                  onChange={(e) => setAuthority((s) => ({ ...s, [domain]: e.target.value }))}
                >
                  {AUTHORITY_OPTIONS.map(([k, l]) => (
                    <option key={k} value={k}>
                      {l}
                    </option>
                  ))}
                </select>,
              ),
            )}
          </div>
          {Object.entries(conn.authority).filter(([k]) => !(k in DOMAIN_LABEL)).length > 0 && (
            <p className="text-xs text-muted-foreground">
              Outros domínios registrados no servidor:{" "}
              {Object.entries(conn.authority)
                .filter(([k]) => !(k in DOMAIN_LABEL))
                .map(([k, v]) => `${k} = ${AUTHORITY_LABEL[v] ?? v}`)
                .join("; ")}
              .
            </p>
          )}
        </fieldset>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={btn} disabled={busy} onClick={submitSave}>
            {saveMutation.isPending ? "Salvando..." : "Salvar configuração (não conecta)"}
          </button>
          <button type="button" className={btn2} onClick={refresh} disabled={busy}>
            Atualizar
          </button>
        </div>
      </section>

      {/* Diagnóstico */}
      <section className={`${card} space-y-3`} aria-labelledby="integration-diagnostics">
        <h3 id="integration-diagnostics" className="font-semibold">
          Diagnóstico
        </h3>
        <p className="text-sm text-muted-foreground">
          Derivado do que o servidor retornou — esta tela não faz ping nem teste de credencial.
        </p>
        <dl className="grid gap-2 text-sm md:grid-cols-2">
          {[...derivedDiagnostics, ...(diagnosticQuery.data ?? []), ...data.diagnostics].map(
            (d, i) => (
              <div key={`${d.label}-${i}`} className="rounded-lg bg-muted/60 p-3">
                <dt className="text-xs text-muted-foreground">{d.label}</dt>
                <dd className="font-medium">{d.value}</dd>
              </div>
            ),
          )}
        </dl>
        <div className="flex flex-wrap items-end gap-2">
          <div className="w-56">
            {field(
              "integration-reconcile-scope",
              "Escopo da reconciliação",
              <select
                id="integration-reconcile-scope"
                className={input}
                value={reconcileScope}
                onChange={(e) => setReconcileScope(e.target.value)}
              >
                <option value="links">Vínculos</option>
                <option value="catalog">Catálogo</option>
                <option value="stock">Estoque</option>
                <option value="orders">Pedidos</option>
                <option value="full">Completa</option>
              </select>,
            )}
          </div>
          <button type="button" className={btn2} disabled={busy} onClick={submitReconcile}>
            {reconcileMutation.isPending ? "Solicitando..." : "Solicitar reconciliação"}
          </button>
        </div>
        <p className="text-xs text-muted-foreground">
          Reconciliação compara contagens/hashes com a fonte oficial e gera evento corretivo ou item
          de divergência — nunca corrige os dois lados em silêncio. Sem conexão, o servidor recusa
          ou só registra a solicitação.
        </p>
      </section>

      {/* Fila e DLQ */}
      <section className={`${card} space-y-3`} aria-labelledby="integration-queue">
        <h3 id="integration-queue" className="font-semibold">
          Fila de eventos e DLQ
        </h3>
        <p className="text-sm text-muted-foreground">
          Eventos são idempotentes: reprocessar não duplica produto, pedido nem baixa de estoque.
          DLQ é a fila de falha definitiva — sai dela só por reprocesso manual depois de corrigir a
          causa.
        </p>
        <div className="flex flex-wrap gap-1" role="group" aria-label="Filtrar fila">
          {(
            [
              ["all", "Todos"],
              ["pending", "Pendentes"],
              ["failed", "Falhas"],
              ["dead_letter", "DLQ"],
              ["done", "Concluídos"],
            ] as [QueueFilter, string][]
          ).map(([k, l]) => (
            <button
              key={k}
              type="button"
              aria-pressed={queueFilter === k}
              onClick={() => setQueueFilter(k)}
              className={`rounded-full px-3 py-1.5 text-sm font-semibold ${
                queueFilter === k ? "bg-primary text-primary-foreground" : "bg-muted"
              }`}
            >
              {l}
            </button>
          ))}
        </div>
        {queue.isLoading ? (
          <Loading label="Carregando fila..." />
        ) : queue.isError ? (
          <p role="alert" className="text-sm text-destructive">
            Fila indisponível: {errText(queue.error)}
            {looksUnavailable(errText(queue.error)) &&
              " (provável migration da Fase 21 não aplicada)."}
          </p>
        ) : filteredEvents.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Nenhum evento neste filtro.{" "}
            {events.length === 0 &&
              "O servidor não retornou eventos — esperado enquanto nada está conectado."}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <caption className="sr-only">
                Eventos de integração com status, tentativas e reprocesso manual
              </caption>
              <thead className="bg-muted text-left">
                <tr>
                  <th scope="col" className={th}>
                    Evento
                  </th>
                  <th scope="col" className={th}>
                    Direção/entidade
                  </th>
                  <th scope="col" className={th}>
                    Status
                  </th>
                  <th scope="col" className={th}>
                    Tentativas
                  </th>
                  <th scope="col" className={th}>
                    Próxima tentativa / erro
                  </th>
                  <th scope="col" className={th}>
                    Criado em
                  </th>
                  <th scope="col" className={th} />
                </tr>
              </thead>
              <tbody>
                {filteredEvents.map((e) => (
                  <tr key={e.id} className="border-t border-border">
                    <td className={td}>
                      <span className="font-medium">{e.eventType ?? e.id}</span>
                      <div className="text-xs text-muted-foreground">
                        {[e.id !== e.eventType ? e.id : undefined, e.externalRef]
                          .filter(Boolean)
                          .join(" · ")}
                      </div>
                    </td>
                    <td className={td}>
                      {[e.direction, e.entity].filter(Boolean).join(" · ") || "—"}
                    </td>
                    <td className={td}>
                      <span
                        className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
                          isFailed(e.status) ? "bg-destructive/15 text-destructive" : "bg-muted"
                        }`}
                      >
                        {STATUS_LABEL[e.status] ?? e.status}
                      </span>
                    </td>
                    <td className={td}>{e.attempts ?? "—"}</td>
                    <td className={td}>
                      {e.nextRetryAt && <div>{fmtDateTime(e.nextRetryAt)}</div>}
                      {e.lastError && (
                        <div className="max-w-64 text-xs text-destructive">{e.lastError}</div>
                      )}
                      {!e.nextRetryAt && !e.lastError && "—"}
                    </td>
                    <td className={td}>{fmtDateTime(e.createdAt)}</td>
                    <td className={td}>
                      {isDeadLetter(e.status) && (
                        <button
                          type="button"
                          className={btn2}
                          disabled={busy}
                          onClick={() => {
                            if (
                              window.confirm(
                                `Recolocar o evento ${e.eventType ?? e.id} na fila? Ele é idempotente (não duplica efeito), mas sem conexão ativa só volta a aguardar.`,
                              )
                            )
                              requeueMutation.mutate(e);
                          }}
                        >
                          Reprocessar
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Logs */}
      <section className={`${card} space-y-3`} aria-labelledby="integration-logs">
        <h3 id="integration-logs" className="font-semibold">
          Logs recentes
        </h3>
        {logsQuery.isError ? (
          <p role="alert" className="text-sm text-destructive">
            Logs indisponíveis: {errText(logsQuery.error)}
          </p>
        ) : (logsQuery.data ?? data.logs).length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Nenhum log retornado pelo servidor — esperado enquanto nada está conectado. Log de
            integração nunca contém segredo, custo ou dado pessoal desnecessário.
          </p>
        ) : (
          <ul className="space-y-1 text-sm">
            {(logsQuery.data ?? data.logs).map((l) => (
              <li key={l.id} className="flex flex-wrap gap-2 border-t border-border pt-1">
                <span className="text-xs text-muted-foreground">{fmtDateTime(l.at)}</span>
                {l.level && (
                  <span
                    className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
                      /error|fail|dead/i.test(l.level)
                        ? "bg-destructive/15 text-destructive"
                        : "bg-muted"
                    }`}
                  >
                    {STATUS_LABEL[l.level] ?? l.level}
                  </span>
                )}
                <span>{l.message}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
