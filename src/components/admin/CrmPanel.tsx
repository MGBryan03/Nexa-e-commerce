import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { formatBRL } from "@/data/products";
import { useAuth } from "@/lib/auth";
import {
  CAMPAIGN_BODY_LIMIT,
  CAMPAIGN_STATUS_LABELS,
  CAMPAIGN_SUBJECT_LIMIT,
  CAMPAIGN_TYPES,
  CAMPAIGN_TYPE_LABELS,
  CONSENT_STATE_LABELS,
  CRM_CHANNELS,
  CRM_CHANNEL_LABELS,
  DELIVERY_STATUS_LABELS,
  SEGMENT_KINDS,
  SEGMENT_KIND_LABELS,
  SEGMENT_KIND_PARAMS,
  TICKET_CATEGORIES,
  TICKET_CATEGORY_LABELS,
  TICKET_PRIORITIES,
  TICKET_PRIORITY_LABELS,
  TICKET_STATUSES,
  TICKET_STATUS_LABELS,
  allowedTicketTransitions,
  describeSegmentCriteria,
  isCampaignEditable,
  isExternalChannel,
  normalizeSegmentCriteria,
  validateCampaignDraft,
  validateSegmentCriteria,
} from "@/lib/crm-core";
import {
  archiveCrmSegment,
  cancelCrmCampaign,
  createCrmCampaign,
  createCrmSegment,
  enqueueCrmCampaign,
  getCrmCampaignReport,
  getCrmProviderSettings,
  getSupportTicketAdmin,
  listCrmCampaigns,
  listCrmCustomers,
  listCrmSegments,
  listSupportTicketsAdmin,
  previewCrmSegment,
  replySupportTicketAdmin,
  updateCrmCampaign,
  updateCrmProviderSettings,
  updateCrmSegment,
  updateSupportTicketAdmin,
  type CampaignType,
  type ChannelProviderSettings,
  type CrmCampaign,
  type CrmChannel,
  type CrmProviderSettings,
  type CrmSegment,
  type SegmentCriteria,
  type SegmentKind,
  type SegmentPreview,
  type SupportTicket,
  type TicketCategory,
  type TicketPriority,
  type TicketStatus,
} from "@/lib/crm.functions";
import {
  AdminCard,
  AdminEmpty,
  AdminError,
  AdminLoading,
  ConfirmDialog,
  Pagination,
} from "./admin-ui";

/**
 * Painel CRM (Fase 33) — módulos `clientes` e `notificacoes` do /admin
 * (este último abre direto na seção Notificações).
 *
 * Contrato real: `crm-core.ts` (rótulos/regras puras), `crm-schemas.ts`
 * (entradas estritas) e `crm.functions.ts` (migration 0024). Autorização
 * é do servidor/RLS por permissão; cada seção só busca quando aberta e
 * mostra o erro real — esconder aba não autoriza nada e nenhum dado é
 * simulado.
 *
 * Canais: in_app/email/whatsapp/push, só esses quatro. Toda campanha é
 * marketing (exige opt-in no canal); aviso transacional de pedido ou
 * suporte não é campanha e não carrega oferta. Canal externo depende
 * de adapter homologado: enquanto `adapterConfigured` for false, nada
 * é entregue por ele — só a notificação no app envia de verdade.
 *
 * PII: o servidor não expõe e-mail nem cidade do cliente (sempre
 * `null`) e já devolve o telefone mascarado sem permissão de
 * edição/exportação; esta tela exibe o telefone como veio e nunca
 * inventa contato. Prévia de segmento é só contagem + IDs de amostra,
 * sem nomes.
 */

export type CrmSection = "customers" | "segments" | "campaigns" | "notifications" | "support";

const SECTIONS: [CrmSection, string][] = [
  ["customers", "Clientes"],
  ["segments", "Segmentos"],
  ["campaigns", "Campanhas"],
  ["notifications", "Notificações"],
  ["support", "Atendimento"],
];

const input = "w-full rounded-md border border-input bg-background px-3 py-2 text-sm";
const btn =
  "inline-flex min-h-9 items-center justify-center gap-1.5 rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:pointer-events-none disabled:opacity-50";
const btn2 =
  "inline-flex min-h-9 items-center justify-center gap-1 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted disabled:pointer-events-none disabled:opacity-50";
const label = "block text-sm font-medium";
const hint = "mt-1 block text-xs text-muted-foreground";
const badge =
  "inline-flex items-center rounded-full border border-border px-2 py-0.5 text-xs font-medium";

const errText = (e: unknown) =>
  e instanceof Error ? e.message : "Algo deu errado. Tente de novo.";
const fmtDate = (v: string | null | undefined) => {
  if (!v) return "—";
  const d = new Date(v.length === 10 ? `${v}T12:00:00` : v);
  return Number.isNaN(d.getTime()) ? v : d.toLocaleString("pt-BR");
};
const toLocalInput = (v: string | null | undefined) => {
  if (!v) return "";
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const idempotencyKey = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `crm-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function CrmPanel({
  initialSection = "customers",
  initialFocus,
}: {
  initialSection?: CrmSection;
  initialFocus?: string;
}) {
  const [section, setSection] = useState<CrmSection>(
    initialFocus === "inativos" || initialFocus === "carrinhos-abandonados"
      ? "segments"
      : initialSection,
  );
  const [notice, setNotice] = useState<string | null>(null);

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">Clientes, campanhas e atendimento</h2>
        <p className="text-sm text-muted-foreground">
          Dados reais da loja. Toda campanha é marketing e só vai para quem consentiu naquele canal
          — quem fez opt-out fica fora; aviso de pedido é transacional e separado de propaganda.
        </p>
      </div>

      <div className="flex flex-wrap gap-2" role="tablist" aria-label="Seções de CRM">
        {SECTIONS.map(([key, text]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={section === key}
            className={section === key ? btn : btn2}
            onClick={() => setSection(key)}
          >
            {text}
          </button>
        ))}
      </div>

      {notice && (
        <p role="status" className="rounded-md border border-border bg-muted px-3 py-2 text-sm">
          {notice}
        </p>
      )}

      {section === "customers" && <CustomersSection />}
      {section === "segments" && <SegmentsSection onNotice={setNotice} />}
      {section === "campaigns" && <CampaignsSection onNotice={setNotice} />}
      {section === "notifications" && <NotificationsSection onNotice={setNotice} />}
      {section === "support" && <SupportSection onNotice={setNotice} />}
    </div>
  );
}

function useInvalidateCrm() {
  const qc = useQueryClient();
  return () => void qc.invalidateQueries({ queryKey: ["admin", "crm"] });
}

function ExternalChannelWarning({
  channel,
  settings,
}: {
  channel: CrmChannel;
  settings?: CrmProviderSettings | undefined;
}) {
  if (!isExternalChannel(channel)) return null;
  if (settings?.externalSendingAvailable) return null;
  return (
    <p
      role="alert"
      className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm"
    >
      Canal externo desativado (sem adapter): {CRM_CHANNEL_LABELS[channel]} ainda não entrega de
      verdade. A campanha pode ficar salva/agendada; ao enfileirar, as entregas ficam aguardando
      provedor (canal desligado) ou falham como provedor não configurado — nada é simulado.
      {settings?.warning ? ` ${settings.warning}` : ""}
    </p>
  );
}

// ---------------------------------------------------------------------------
// Clientes
// ---------------------------------------------------------------------------

const PAGE_SIZE = 20;

function CustomersSection() {
  const list = useServerFn(listCrmCustomers);
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const query = useQuery({
    queryKey: ["admin", "crm", "customers", search, page],
    queryFn: () =>
      list({
        data: { search: search || null, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE },
      }),
  });

  return (
    <AdminCard
      title="Clientes"
      description="O servidor não expõe e-mail nem cidade nesta lista e já mascara o telefone sem permissão de edição/exportação."
    >
      <form
        className="mb-3 flex flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setPage(1);
          setSearch(searchInput.trim());
        }}
      >
        <label className="min-w-56 flex-1">
          <span className="sr-only">Buscar cliente por nome</span>
          <input
            className={input}
            placeholder="Buscar por nome…"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
          />
        </label>
        <button type="submit" className={btn2}>
          Buscar
        </button>
        {search && (
          <button
            type="button"
            className={btn2}
            onClick={() => {
              setSearchInput("");
              setSearch("");
              setPage(1);
            }}
          >
            Limpar
          </button>
        )}
      </form>

      {query.isLoading ? (
        <AdminLoading label="Carregando clientes…" />
      ) : query.isError ? (
        <AdminError message={errText(query.error)} onRetry={() => void query.refetch()} />
      ) : query.data && query.data.customers.length === 0 ? (
        <AdminEmpty
          title="Nenhum cliente encontrado"
          description={search ? `Nada para “${search}”.` : "Ainda não há clientes cadastrados."}
        />
      ) : query.data ? (
        <div className="space-y-3">
          <ul className="divide-y divide-border">
            {query.data.customers.map((c) => (
              <li key={c.id} className="py-3">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <p className="font-medium">{c.name ?? "Cliente sem nome"}</p>
                  <p className="text-sm text-muted-foreground">
                    {c.ordersCount} pedido(s) · {formatBRL(c.totalSpentCents / 100)} em compras
                    {c.avgTicketCents != null &&
                      ` · ticket médio ${formatBRL(c.avgTicketCents / 100)}`}
                    {` · ${c.loyaltyPoints} ponto(s)`}
                    {c.loyaltyPending > 0 && ` (${c.loyaltyPending} pendente(s))`}
                    {c.openTickets > 0 && ` · ${c.openTickets} chamado(s) aberto(s)`}
                  </p>
                </div>
                <p className="mt-0.5 text-sm text-muted-foreground">
                  {c.phone
                    ? `Telefone: ${c.phone}${c.phoneMasked ? " (mascarado pelo servidor)" : ""}`
                    : "Sem telefone cadastrado"}
                  {c.lastOrderAt && ` · último pedido ${fmtDate(c.lastOrderAt)}`}
                  {c.registeredAt && ` · cliente desde ${fmtDate(c.registeredAt)}`}
                  {c.hasBirthDate &&
                    ` · aniversário informado${c.birthDate ? `: ${fmtDate(c.birthDate)}` : ""}`}
                  {c.serviceStatus !== "active" && ` · status: ${c.serviceStatus}`}
                </p>
                {(c.tags.length > 0 || c.internalNotes) && (
                  <p className="mt-0.5 text-sm text-muted-foreground">
                    {c.tags.length > 0 && `Tags: ${c.tags.join(", ")}`}
                    {c.tags.length > 0 && c.internalNotes && " · "}
                    {c.internalNotes && `Nota interna: ${c.internalNotes}`}
                  </p>
                )}
                <p
                  className="mt-1.5 flex flex-wrap gap-1.5"
                  aria-label="Consentimento de marketing"
                >
                  {CRM_CHANNELS.map((ch) => (
                    <span key={ch} className={badge}>
                      {CRM_CHANNEL_LABELS[ch]}: {CONSENT_STATE_LABELS[c.consents[ch]]}
                    </span>
                  ))}
                </p>
              </li>
            ))}
          </ul>
          <Pagination
            page={page}
            total={Math.max(1, Math.ceil(query.data.total / PAGE_SIZE))}
            totalItems={query.data.total}
            pageSize={PAGE_SIZE}
            onChange={setPage}
          />
        </div>
      ) : null}
    </AdminCard>
  );
}

// ---------------------------------------------------------------------------
// Segmentos: kind + parâmetros válidos por kind (crm-core)
// ---------------------------------------------------------------------------

type BirthdayMode = "default" | "month" | "days";

interface SegmentForm {
  id?: string | undefined;
  name: string;
  description: string;
  kind: SegmentKind;
  days: string;
  minOrders: string;
  minPoints: string;
  categorySlug: string;
  month: string;
  birthdayMode: BirthdayMode;
}
const emptySegmentForm: SegmentForm = {
  name: "",
  description: "",
  kind: "new",
  days: "",
  minOrders: "",
  minPoints: "",
  categorySlug: "",
  month: "",
  birthdayMode: "default",
};

const intOrNull = (v: string): number | null => (v.trim() === "" ? null : Number(v));

/** Só os parâmetros que o kind aceita; vazio = padrão do banco. */
function formCriteria(f: SegmentForm): SegmentCriteria {
  const allowed = SEGMENT_KIND_PARAMS[f.kind];
  const criteria: SegmentCriteria = { kind: f.kind };
  if (allowed.includes("days") && (f.kind !== "birthday" || f.birthdayMode === "days"))
    criteria.days = intOrNull(f.days);
  if (allowed.includes("minOrders")) criteria.minOrders = intOrNull(f.minOrders);
  if (allowed.includes("minPoints")) criteria.minPoints = intOrNull(f.minPoints);
  if (allowed.includes("categorySlug"))
    criteria.categorySlug = f.categorySlug.trim().toLowerCase() || null;
  if (allowed.includes("month") && f.birthdayMode === "month") criteria.month = intOrNull(f.month);
  return criteria;
}

const segmentToForm = (s: CrmSegment): SegmentForm => ({
  id: s.id,
  name: s.name,
  description: s.description ?? "",
  kind: s.criteria.kind,
  days: s.criteria.days?.toString() ?? "",
  minOrders: s.criteria.minOrders?.toString() ?? "",
  minPoints: s.criteria.minPoints?.toString() ?? "",
  categorySlug: s.criteria.categorySlug ?? "",
  month: s.criteria.month?.toString() ?? "",
  birthdayMode: s.criteria.month != null ? "month" : s.criteria.days != null ? "days" : "default",
});

const MONTH_NAMES = [
  "Janeiro",
  "Fevereiro",
  "Março",
  "Abril",
  "Maio",
  "Junho",
  "Julho",
  "Agosto",
  "Setembro",
  "Outubro",
  "Novembro",
  "Dezembro",
];

/** Rótulo/ajuda do parâmetro `days` muda conforme o kind. */
const DAYS_FIELD: Partial<Record<SegmentKind, { text: string; hint: string }>> = {
  new: { text: "Cadastrado nos últimos (dias)", hint: "Vazio usa o padrão: 30 dias." },
  recurrent: {
    text: "Janela dos pedidos (dias)",
    hint: "Vazio conta o histórico todo; preenchido, só pedidos da janela.",
  },
  inactive: { text: "Sem pedido há mais de (dias)", hint: "Vazio usa o padrão: 60 dias." },
  abandoned_cart: {
    text: "Carrinho abandonado visto nos últimos (dias)",
    hint: "Vazio usa o padrão: 30 dias. Só carrinho ativo, com itens.",
  },
  category: {
    text: "Compra da categoria nos últimos (dias)",
    hint: "Vazio conta o histórico todo.",
  },
  birthday: { text: "Aniversário nos próximos (dias)", hint: "Informe de 1 a 3650 dias." },
};
const MIN_ORDERS_HINT: Partial<Record<SegmentKind, string>> = {
  new: "Vazio usa o padrão: 0 (só o cadastro recente). Pedidos cancelados não contam.",
  recurrent: "Vazio usa o padrão: 2 pedidos não cancelados.",
  inactive: "Vazio usa o padrão: 1. Quem nunca comprou não entra.",
  category: "Vazio usa o padrão: 1 pedido não cancelado com a categoria.",
};

function SegmentsSection({ onNotice }: { onNotice: (m: string) => void }) {
  const list = useServerFn(listCrmSegments);
  const create = useServerFn(createCrmSegment);
  const update = useServerFn(updateCrmSegment);
  const archive = useServerFn(archiveCrmSegment);
  const preview = useServerFn(previewCrmSegment);
  const invalidate = useInvalidateCrm();
  const [form, setFormState] = useState<SegmentForm>(emptySegmentForm);
  const [previewResult, setPreviewResult] = useState<SegmentPreview | null>(null);
  const [archiving, setArchiving] = useState<CrmSegment | null>(null);

  const setForm = (next: SegmentForm) => {
    setFormState(next);
    setPreviewResult(null);
  };

  const query = useQuery({
    queryKey: ["admin", "crm", "segments", "all"],
    queryFn: () => list({ data: { includeArchived: true, limit: 100, offset: 0 } }),
  });

  const criteria = formCriteria(form);
  const criteriaErrors = validateSegmentCriteria(criteria);
  const allowedParams = SEGMENT_KIND_PARAMS[form.kind];
  const daysField = DAYS_FIELD[form.kind];

  const saveMut = useMutation({
    mutationFn: async () => {
      if (!form.name.trim()) throw new Error("Dê um nome ao segmento.");
      if (criteriaErrors.length) throw new Error(criteriaErrors.join(" "));
      const data = {
        name: form.name.trim(),
        description: form.description.trim() || null,
        criteria: normalizeSegmentCriteria(criteria),
      };
      if (form.id) await update({ data: { id: form.id, ...data } });
      else await create({ data });
    },
    onSuccess: () => {
      onNotice(form.id ? "Segmento atualizado." : "Segmento criado.");
      setForm(emptySegmentForm);
      invalidate();
    },
    onError: (e) => onNotice(errText(e)),
  });
  const previewMut = useMutation({
    mutationFn: (args: { criteria: SegmentCriteria } | { segmentId: string }) =>
      preview({ data: args }),
    onSuccess: setPreviewResult,
    onError: (e) => onNotice(errText(e)),
  });

  const numField = (
    key: "days" | "minOrders" | "minPoints",
    text: string,
    fieldHint: string,
    min: number,
    max: number,
  ) => (
    <label className={label}>
      {text}
      <input
        className={input}
        type="number"
        min={min}
        max={max}
        step={1}
        value={form[key]}
        onChange={(e) => setForm({ ...form, [key]: e.target.value })}
      />
      <span className={hint}>{fieldHint}</span>
    </label>
  );

  return (
    <div className="space-y-4">
      <AdminCard
        title={form.id ? "Editar segmento" : "Novo segmento"}
        description="Um tipo de segmento por vez, só com os parâmetros que ele aceita. Campo vazio usa o padrão do banco, explicitado na descrição abaixo — quem aprova a campanha lê exatamente quem entra."
      >
        <form
          className="grid gap-3 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            saveMut.mutate();
          }}
        >
          <label className={label}>
            Nome *
            <input
              className={input}
              value={form.name}
              maxLength={120}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder="Ex.: Compraram 3+ vezes"
              required
            />
          </label>
          <label className={label}>
            Descrição
            <input
              className={input}
              value={form.description}
              maxLength={500}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
            />
          </label>
          <label className={label}>
            Tipo de segmento
            <select
              className={input}
              value={form.kind}
              onChange={(e) => setForm({ ...form, kind: e.target.value as SegmentKind })}
            >
              {SEGMENT_KINDS.map((k) => (
                <option key={k} value={k}>
                  {SEGMENT_KIND_LABELS[k]}
                </option>
              ))}
            </select>
          </label>

          {form.kind === "birthday" && (
            <label className={label}>
              Aniversário por
              <select
                className={input}
                value={form.birthdayMode}
                onChange={(e) => setForm({ ...form, birthdayMode: e.target.value as BirthdayMode })}
              >
                <option value="default">Mês atual (padrão)</option>
                <option value="month">Mês específico</option>
                <option value="days">Próximos dias</option>
              </select>
              <span className={hint}>
                Só entra quem informou a data de nascimento voluntariamente; quem não informou fica
                fora.
              </span>
            </label>
          )}
          {form.kind === "birthday" && form.birthdayMode === "month" && (
            <label className={label}>
              Mês do aniversário *
              <select
                className={input}
                value={form.month}
                onChange={(e) => setForm({ ...form, month: e.target.value })}
              >
                <option value="">Escolha o mês…</option>
                {MONTH_NAMES.map((name, i) => (
                  <option key={name} value={i + 1}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {allowedParams.includes("categorySlug") && (
            <label className={label}>
              Categoria comprada (slug) *
              <input
                className={input}
                value={form.categorySlug}
                maxLength={80}
                placeholder="Ex.: bebidas"
                onChange={(e) => setForm({ ...form, categorySlug: e.target.value })}
              />
              <span className={hint}>Slug da categoria: letras minúsculas, números e hífen.</span>
            </label>
          )}
          {allowedParams.includes("days") &&
            (form.kind !== "birthday" || form.birthdayMode === "days") &&
            daysField &&
            numField("days", daysField.text, daysField.hint, 1, 3650)}
          {allowedParams.includes("minOrders") &&
            numField(
              "minOrders",
              "Pedidos mínimos (não cancelados)",
              MIN_ORDERS_HINT[form.kind] ?? "",
              0,
              10_000,
            )}
          {allowedParams.includes("minPoints") &&
            numField(
              "minPoints",
              "Pontos de fidelidade disponíveis mínimos",
              "Vazio usa o padrão: 1 ponto.",
              0,
              100_000_000,
            )}

          <div className="sm:col-span-2">
            {criteriaErrors.length > 0 ? (
              <p role="alert" className="text-sm text-destructive">
                {criteriaErrors.join(" ")}
              </p>
            ) : (
              <p className="rounded-md border border-border bg-muted px-3 py-2 text-sm">
                <span className="font-medium">Quem entra: </span>
                {describeSegmentCriteria(criteria)}
              </p>
            )}
          </div>

          <div className="flex flex-wrap gap-2 sm:col-span-2">
            <button
              type="submit"
              className={btn}
              disabled={saveMut.isPending || criteriaErrors.length > 0}
            >
              {saveMut.isPending ? "Salvando…" : form.id ? "Salvar segmento" : "Criar segmento"}
            </button>
            <button
              type="button"
              className={btn2}
              disabled={previewMut.isPending || criteriaErrors.length > 0}
              onClick={() => previewMut.mutate({ criteria: normalizeSegmentCriteria(criteria) })}
            >
              {previewMut.isPending ? "Calculando…" : "Pré-visualizar público"}
            </button>
            {form.id && (
              <button type="button" className={btn2} onClick={() => setForm(emptySegmentForm)}>
                Cancelar edição
              </button>
            )}
          </div>
        </form>

        {previewResult && (
          <div
            className="mt-4 rounded-md border border-border bg-muted px-3 py-2 text-sm"
            role="status"
          >
            <p className="font-medium">
              Prévia: {previewResult.count} cliente(s) neste segmento agora.
            </p>
            {previewResult.sampleIds.length > 0 && (
              <>
                <p className={hint}>Amostra de IDs (sem nomes nem contato):</p>
                <ul className="mt-1 space-y-0.5 font-mono text-xs text-muted-foreground">
                  {previewResult.sampleIds.slice(0, 10).map((id) => (
                    <li key={id} className="break-all">
                      {id}
                    </li>
                  ))}
                </ul>
              </>
            )}
            <p className={hint}>
              É o tamanho do segmento, antes do filtro de consentimento: o público final é
              recalculado ao enfileirar a campanha, já sem quem fez opt-out no canal.
            </p>
          </div>
        )}
      </AdminCard>

      <AdminCard title="Segmentos salvos">
        {query.isLoading ? (
          <AdminLoading label="Carregando segmentos…" />
        ) : query.isError ? (
          <AdminError message={errText(query.error)} onRetry={() => void query.refetch()} />
        ) : query.data && query.data.segments.length === 0 ? (
          <AdminEmpty
            title="Nenhum segmento ainda"
            description="Crie o primeiro no formulário acima."
          />
        ) : (
          <ul className="divide-y divide-border">
            {(query.data?.segments ?? []).map((s) => (
              <li key={s.id} className="py-3">
                <p className="font-medium">
                  {s.name} <span className={badge}>{SEGMENT_KIND_LABELS[s.criteria.kind]}</span>{" "}
                  {s.status === "archived" && <span className={badge}>Arquivado</span>}
                </p>
                {s.description && <p className="text-sm text-muted-foreground">{s.description}</p>}
                <p className="mt-0.5 text-sm text-muted-foreground">{s.criteriaDescription}</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {s.status !== "archived" && (
                    <button
                      type="button"
                      className={btn2}
                      onClick={() => setForm(segmentToForm(s))}
                    >
                      Editar
                    </button>
                  )}
                  <button
                    type="button"
                    className={btn2}
                    disabled={previewMut.isPending}
                    onClick={() => previewMut.mutate({ segmentId: s.id })}
                  >
                    Pré-visualizar
                  </button>
                  {s.status !== "archived" && (
                    <button type="button" className={btn2} onClick={() => setArchiving(s)}>
                      Arquivar
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </AdminCard>

      <ConfirmDialog
        open={archiving != null}
        onOpenChange={(open) => {
          if (!open) setArchiving(null);
        }}
        title={`Arquivar “${archiving?.name ?? ""}”?`}
        description="O segmento sai das opções de campanha e não pode mais ser editado nem enfileirado. Campanhas já enviadas não mudam."
        confirmLabel="Arquivar segmento"
        onConfirm={async () => {
          if (!archiving) return;
          await archive({ data: { id: archiving.id } });
          onNotice("Segmento arquivado.");
          invalidate();
        }}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Campanhas (todas marketing; transacional não é campanha)
// ---------------------------------------------------------------------------

interface CampaignForm {
  id?: string | undefined;
  name: string;
  type: CampaignType;
  segmentId: string;
  channel: CrmChannel;
  subject: string;
  body: string;
  couponCode: string;
  scheduledAt: string; // datetime-local
}
const emptyCampaignForm: CampaignForm = {
  name: "",
  type: "offer",
  segmentId: "",
  channel: "in_app",
  subject: "",
  body: "",
  couponCode: "",
  scheduledAt: "",
};

function CampaignsSection({ onNotice }: { onNotice: (m: string) => void }) {
  const list = useServerFn(listCrmCampaigns);
  const listSegments = useServerFn(listCrmSegments);
  const getSettings = useServerFn(getCrmProviderSettings);
  const create = useServerFn(createCrmCampaign);
  const update = useServerFn(updateCrmCampaign);
  const enqueue = useServerFn(enqueueCrmCampaign);
  const cancel = useServerFn(cancelCrmCampaign);
  const report = useServerFn(getCrmCampaignReport);
  const invalidate = useInvalidateCrm();

  const [form, setForm] = useState<CampaignForm>(emptyCampaignForm);
  const [confirmEnqueue, setConfirmEnqueue] = useState<CrmCampaign | null>(null);
  const [confirmCancel, setConfirmCancel] = useState<CrmCampaign | null>(null);
  const [reportFor, setReportFor] = useState<CrmCampaign | null>(null);

  const campaignsQ = useQuery({
    queryKey: ["admin", "crm", "campaigns"],
    queryFn: () => list({ data: { status: null, channel: null, limit: 50, offset: 0 } }),
  });
  const segmentsQ = useQuery({
    queryKey: ["admin", "crm", "segments", "active"],
    queryFn: () => listSegments({ data: { includeArchived: false, limit: 100, offset: 0 } }),
  });
  const settingsQ = useQuery({
    queryKey: ["admin", "crm", "provider-settings"],
    queryFn: () => getSettings(),
    retry: false,
  });
  const reportQ = useQuery({
    queryKey: ["admin", "crm", "report", reportFor?.id],
    enabled: reportFor != null,
    queryFn: () => report({ data: { campaignId: reportFor?.id ?? "" } }),
  });

  const saveMut = useMutation({
    mutationFn: async (mode: "draft" | "scheduled") => {
      if (!form.name.trim()) throw new Error("Dê um nome à campanha.");
      if (!form.segmentId) throw new Error("Escolha o segmento que vai receber.");
      if (mode === "scheduled" && !form.scheduledAt)
        throw new Error("Escolha data e hora para agendar, ou salve como rascunho.");
      const scheduledAt =
        mode === "scheduled" && form.scheduledAt ? new Date(form.scheduledAt).toISOString() : null;
      const data = {
        name: form.name.trim(),
        type: form.type,
        channel: form.channel,
        segmentId: form.segmentId,
        subject: form.subject.trim() || null,
        body: form.body.trim(),
        couponCode: form.couponCode.trim().toUpperCase() || null,
        scheduledAt,
      };
      const errors = validateCampaignDraft(data);
      if (errors.length) throw new Error(errors.join(" "));
      if (form.id) await update({ data: { id: form.id, ...data } });
      else await create({ data });
      return mode;
    },
    onSuccess: (mode) => {
      onNotice(
        mode === "scheduled"
          ? "Campanha agendada. Nada é enviado antes de enfileirar na data/hora marcada."
          : "Rascunho salvo. Nada foi enviado.",
      );
      setForm(emptyCampaignForm);
      invalidate();
    },
    onError: (e) => onNotice(errText(e)),
  });

  const segmentName = useMemo(
    () => segmentsQ.data?.segments.find((s) => s.id === form.segmentId)?.name,
    [segmentsQ.data, form.segmentId],
  );

  return (
    <div className="space-y-4">
      <AdminCard
        title={form.id ? "Editar campanha" : "Nova campanha"}
        description="Toda campanha é marketing: só recebe quem consentiu naquele canal. Salvar rascunho ou agendar não envia nada; o envio só acontece ao enfileirar, com confirmação. Personalização {{nome}} ainda não é renderizada no envio, por isso o texto não aceita variáveis."
      >
        <form className="grid gap-3 sm:grid-cols-2" onSubmit={(e) => e.preventDefault()}>
          <label className={label}>
            Nome interno *
            <input
              className={input}
              value={form.name}
              maxLength={120}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder="Ex.: Oferta de fim de semana"
            />
          </label>
          <label className={label}>
            Tipo (marketing)
            <select
              className={input}
              value={form.type}
              onChange={(e) => setForm({ ...form, type: e.target.value as CampaignType })}
            >
              {CAMPAIGN_TYPES.map((k) => (
                <option key={k} value={k}>
                  {CAMPAIGN_TYPE_LABELS[k]}
                </option>
              ))}
            </select>
            <span className={hint}>
              Todos os tipos exigem consentimento de marketing no canal; aviso de serviço
              (transacional) não é campanha.
            </span>
          </label>
          <label className={label}>
            Segmento *
            <select
              className={input}
              value={form.segmentId}
              onChange={(e) => setForm({ ...form, segmentId: e.target.value })}
            >
              <option value="">Escolha o segmento…</option>
              {(segmentsQ.data?.segments ?? []).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
            {segmentsQ.isError && (
              <span className={hint}>
                Não foi possível carregar os segmentos: {errText(segmentsQ.error)}
              </span>
            )}
            {segmentsQ.data?.segments.length === 0 && (
              <span className={hint}>Crie um segmento na aba Segmentos antes da campanha.</span>
            )}
          </label>
          <label className={label}>
            Canal
            <select
              className={input}
              value={form.channel}
              onChange={(e) => setForm({ ...form, channel: e.target.value as CrmChannel })}
            >
              {CRM_CHANNELS.map((k) => (
                <option key={k} value={k}>
                  {CRM_CHANNEL_LABELS[k]}
                </option>
              ))}
            </select>
          </label>
          <label className={label}>
            {form.channel === "email" ? "Assunto do e-mail *" : "Título/assunto (opcional)"}
            <input
              className={input}
              value={form.subject}
              maxLength={CAMPAIGN_SUBJECT_LIMIT}
              onChange={(e) => setForm({ ...form, subject: e.target.value })}
            />
            <span className={hint}>
              Até {CAMPAIGN_SUBJECT_LIMIT} caracteres.
              {form.channel === "in_app" && " No app, vira o título da notificação."}
            </span>
          </label>
          <label className={label}>
            Código do cupom{form.type === "coupon" ? " *" : " (opcional)"}
            <input
              className={input}
              value={form.couponCode}
              maxLength={40}
              placeholder="Ex.: VOLTA10"
              onChange={(e) => setForm({ ...form, couponCode: e.target.value.toUpperCase() })}
            />
            <span className={hint}>
              {form.type === "coupon"
                ? "Campanha de cupom exige um cupom ativo com este código."
                : "Preencha só se a mensagem citar um cupom ativo."}{" "}
              Maiúsculas, números, _ e -, de 3 a 40 caracteres.
            </span>
          </label>
          <label className={label}>
            Agendar para
            <input
              className={input}
              type="datetime-local"
              value={form.scheduledAt}
              onChange={(e) => setForm({ ...form, scheduledAt: e.target.value })}
            />
            <span className={hint}>
              Só vale ao clicar em “Agendar campanha”; rascunho ignora esta data. Não há envio
              automático na hora marcada: é preciso enfileirar quando chegar a hora.
            </span>
          </label>
          <label className={`${label} sm:col-span-2`}>
            Mensagem *
            <textarea
              className={input}
              rows={4}
              value={form.body}
              maxLength={CAMPAIGN_BODY_LIMIT}
              onChange={(e) => setForm({ ...form, body: e.target.value })}
              placeholder="Texto que o cliente vai ler, sem variáveis…"
            />
            <span className={hint}>
              {form.body.trim().length}/{CAMPAIGN_BODY_LIMIT} caracteres.
            </span>
          </label>
        </form>

        <div className="mt-3 space-y-3">
          <ExternalChannelWarning channel={form.channel} settings={settingsQ.data?.settings} />
          <div
            className="rounded-md border border-border bg-muted px-3 py-2 text-sm"
            aria-label="Prévia da campanha"
          >
            <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Prévia · {CRM_CHANNEL_LABELS[form.channel]} · {CAMPAIGN_TYPE_LABELS[form.type]} ·
              marketing
              {segmentName ? ` · para ${segmentName}` : ""}
              {form.scheduledAt
                ? ` · agendada para ${fmtDate(new Date(form.scheduledAt).toISOString())}`
                : ""}
            </p>
            {form.subject.trim() && <p className="mt-1 font-semibold">{form.subject}</p>}
            <p className="mt-1 whitespace-pre-wrap">{form.body || "A mensagem aparece aqui."}</p>
            {form.couponCode.trim() && (
              <p className="mt-1 text-sm">Cupom: {form.couponCode.trim().toUpperCase()}</p>
            )}
            <p className={hint}>
              Quem não consentiu ou fez opt-out neste canal fica fora automaticamente ao enfileirar.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={btn2}
              disabled={saveMut.isPending}
              onClick={() => saveMut.mutate("draft")}
            >
              Salvar rascunho
            </button>
            <button
              type="button"
              className={btn}
              disabled={saveMut.isPending}
              onClick={() => saveMut.mutate("scheduled")}
            >
              Agendar campanha
            </button>
            {form.id && (
              <button type="button" className={btn2} onClick={() => setForm(emptyCampaignForm)}>
                Cancelar edição
              </button>
            )}
          </div>
        </div>
      </AdminCard>

      <AdminCard title="Campanhas">
        {campaignsQ.isLoading ? (
          <AdminLoading label="Carregando campanhas…" />
        ) : campaignsQ.isError ? (
          <AdminError
            message={errText(campaignsQ.error)}
            onRetry={() => void campaignsQ.refetch()}
          />
        ) : campaignsQ.data && campaignsQ.data.campaigns.length === 0 ? (
          <AdminEmpty
            title="Nenhuma campanha ainda"
            description="Crie a primeira no formulário acima."
          />
        ) : (
          <ul className="divide-y divide-border">
            {(campaignsQ.data?.campaigns ?? []).map((c) => {
              const due = !c.scheduledAt || new Date(c.scheduledAt).getTime() <= Date.now();
              const cancellable = ["draft", "scheduled", "queued", "processing"].includes(c.status);
              return (
                <li key={c.id} className="py-3">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <p className="font-medium">{c.name}</p>
                    <span className={badge}>{CAMPAIGN_STATUS_LABELS[c.status]}</span>
                  </div>
                  <p className="mt-0.5 text-sm text-muted-foreground">
                    {CRM_CHANNEL_LABELS[c.channel]} · {CAMPAIGN_TYPE_LABELS[c.type]} · marketing
                    {c.segmentName && ` · ${c.segmentName}`}
                    {c.couponCode && ` · cupom ${c.couponCode}`}
                    {c.scheduledAt && ` · agendada para ${fmtDate(c.scheduledAt)}`}
                    {c.confirmedAt && ` · enfileirada em ${fmtDate(c.confirmedAt)}`}
                    {c.createdAt && ` · criada em ${fmtDate(c.createdAt)}`}
                  </p>
                  {c.subject && <p className="mt-1 text-sm font-medium">{c.subject}</p>}
                  <p className="mt-0.5 line-clamp-2 text-sm text-muted-foreground">{c.body}</p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {isCampaignEditable(c.status) && (
                      <>
                        <button
                          type="button"
                          className={btn2}
                          onClick={() =>
                            setForm({
                              id: c.id,
                              name: c.name,
                              type: c.type,
                              segmentId: c.segmentId ?? "",
                              channel: c.channel,
                              subject: c.subject ?? "",
                              body: c.body,
                              couponCode: c.couponCode ?? "",
                              scheduledAt: toLocalInput(c.scheduledAt),
                            })
                          }
                        >
                          Editar
                        </button>
                        <button
                          type="button"
                          className={btn}
                          disabled={!due}
                          title={
                            due
                              ? undefined
                              : "Campanha agendada para o futuro: enfileire na data/hora marcada."
                          }
                          onClick={() => setConfirmEnqueue(c)}
                        >
                          Enfileirar envio agora
                        </button>
                      </>
                    )}
                    {cancellable && (
                      <button type="button" className={btn2} onClick={() => setConfirmCancel(c)}>
                        Cancelar campanha
                      </button>
                    )}
                    <button
                      type="button"
                      className={btn2}
                      onClick={() => setReportFor(reportFor?.id === c.id ? null : c)}
                    >
                      Relatório de entrega
                    </button>
                  </div>
                  {isCampaignEditable(c.status) && !due && (
                    <p className={hint}>
                      Agendada para o futuro: o botão de enfileirar libera na data/hora marcada (não
                      há envio automático).
                    </p>
                  )}
                  {reportFor?.id === c.id && (
                    <div className="mt-3 rounded-md border border-border bg-muted px-3 py-2 text-sm">
                      {reportQ.isLoading ? (
                        <AdminLoading label="Carregando relatório…" rows={2} />
                      ) : reportQ.isError ? (
                        <AdminError
                          message={errText(reportQ.error)}
                          onRetry={() => void reportQ.refetch()}
                        />
                      ) : reportQ.data ? (
                        <>
                          <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                            <div>
                              <dt className="text-xs text-muted-foreground">Total</dt>
                              <dd className="text-base font-semibold">{reportQ.data.total}</dd>
                            </div>
                            {Object.entries(reportQ.data.byStatus)
                              .filter(([, v]) => v > 0)
                              .map(([status, v]) => (
                                <div key={status}>
                                  <dt className="text-xs text-muted-foreground">
                                    {DELIVERY_STATUS_LABELS[
                                      status as keyof typeof DELIVERY_STATUS_LABELS
                                    ] ?? status}
                                  </dt>
                                  <dd className="text-base font-semibold">{v}</dd>
                                </div>
                              ))}
                          </dl>
                          <p className={hint}>
                            Taxa de entrega:{" "}
                            {reportQ.data.deliveryRate == null
                              ? "sem base (nenhuma tentativa ainda)"
                              : `${Math.round(reportQ.data.deliveryRate * 100)}%`}
                            {" · "}Taxa de falha:{" "}
                            {reportQ.data.failureRate == null
                              ? "sem base"
                              : `${Math.round(reportQ.data.failureRate * 100)}%`}
                            {reportQ.data.truncated &&
                              " · Relatório parcial: há mais entregas que o teto de leitura."}
                          </p>
                        </>
                      ) : null}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </AdminCard>

      <ConfirmDialog
        open={confirmEnqueue != null}
        onOpenChange={(open) => {
          if (!open) setConfirmEnqueue(null);
        }}
        title={`Enfileirar “${confirmEnqueue?.name ?? ""}” agora?`}
        description={
          confirmEnqueue
            ? `Campanha de marketing para o segmento ${confirmEnqueue.segmentName ?? "escolhido"} por ${CRM_CHANNEL_LABELS[confirmEnqueue.channel]}, só para quem consentiu nesse canal e dentro do teto de frequência (opt-out fica fora). ${
                isExternalChannel(confirmEnqueue.channel)
                  ? "Canal externo só entrega com adapter configurado e homologado; sem isso as entregas aguardam provedor ou falham como não configurado, nunca são simuladas."
                  : "A mensagem aparece dentro da conta do cliente."
              } Depois de enfileirar, não dá para editar o texto.`
            : undefined
        }
        confirmLabel="Enfileirar envio"
        destructive={false}
        onConfirm={async () => {
          if (!confirmEnqueue) return;
          const result = await enqueue({
            data: { id: confirmEnqueue.id, idempotencyKey: idempotencyKey() },
          });
          onNotice(
            result.duplicate
              ? "Esta campanha já estava enfileirada (nada duplicado)."
              : `Campanha enfileirada: segmento com ${result.segmentCount} cliente(s), ${result.queued} na fila, ${result.disabled} aguardando provedor, ${result.blockedConsent} sem consentimento, ${result.suppressedFrequency} pelo teto de frequência${result.alreadyExisted > 0 ? `, ${result.alreadyExisted} já existiam` : ""}.`,
          );
          invalidate();
        }}
      />
      <ConfirmDialog
        open={confirmCancel != null}
        onOpenChange={(open) => {
          if (!open) setConfirmCancel(null);
        }}
        title={`Cancelar “${confirmCancel?.name ?? ""}”?`}
        description="A campanha não será enviada e as entregas ainda não enviadas são canceladas. Mensagens já entregues não são recolhidas."
        confirmLabel="Cancelar campanha"
        onConfirm={async () => {
          if (!confirmCancel) return;
          const result = await cancel({ data: { id: confirmCancel.id } });
          onNotice(
            result.duplicate
              ? "Esta campanha já estava cancelada."
              : `Campanha cancelada (${result.deliveriesCancelled} entrega(s) cancelada(s)).`,
          );
          invalidate();
        }}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Notificações: provedores por canal externo + teto de frequência
// ---------------------------------------------------------------------------

const EXTERNAL_PROVIDER_CHANNELS = [
  { key: "email", text: "E-mail" },
  { key: "whatsapp", text: "WhatsApp" },
  { key: "push", text: "Push" },
] as const;
type ExternalProviderKey = (typeof EXTERNAL_PROVIDER_CHANNELS)[number]["key"];

const PROVIDER_SLUG_RE = /^[a-z][a-z0-9_-]{1,63}$/;
const SECRET_REF_RE = /^[A-Z][A-Z0-9_]{2,127}$/;

function normalizedChannel(c: ChannelProviderSettings): ChannelProviderSettings {
  return {
    enabled: c.enabled,
    provider: c.provider?.trim().toLowerCase() || null,
    secretRef: c.secretRef?.trim().toUpperCase() || null,
  };
}

function providerSettingsErrors(settings: CrmProviderSettings): string[] {
  const errors: string[] = [];
  for (const { key, text } of EXTERNAL_PROVIDER_CHANNELS) {
    const c = normalizedChannel(settings[key]);
    if (c.provider && !PROVIDER_SLUG_RE.test(c.provider))
      errors.push(`${text}: provedor inválido (slug minúsculo: letras, números, _ e -).`);
    if (c.secretRef && !SECRET_REF_RE.test(c.secretRef))
      errors.push(
        `${text}: secret_ref é só o nome da referência (MAIÚSCULAS, números e _), nunca o valor do segredo.`,
      );
    if (c.enabled && !c.provider) errors.push(`${text} ligado exige o provedor configurado.`);
    if (c.enabled && !c.secretRef)
      errors.push(`${text} ligado exige o secret_ref (nome da referência do segredo).`);
  }
  if (
    !Number.isInteger(settings.frequencyCapMax) ||
    settings.frequencyCapMax < 1 ||
    settings.frequencyCapMax > 100
  )
    errors.push("Teto de frequência: máximo entre 1 e 100 campanhas por janela.");
  if (
    !Number.isInteger(settings.frequencyCapDays) ||
    settings.frequencyCapDays < 0 ||
    settings.frequencyCapDays > 365
  )
    errors.push("Teto de frequência: janela entre 0 (sem teto) e 365 dias.");
  return errors;
}

function NotificationsSection({ onNotice }: { onNotice: (m: string) => void }) {
  const getSettings = useServerFn(getCrmProviderSettings);
  const saveSettings = useServerFn(updateCrmProviderSettings);
  const invalidate = useInvalidateCrm();
  const [draft, setDraft] = useState<CrmProviderSettings | null>(null);

  const query = useQuery({
    queryKey: ["admin", "crm", "provider-settings"],
    queryFn: () => getSettings(),
  });
  const settings = draft ?? query.data?.settings ?? null;
  const errors = settings ? providerSettingsErrors(settings) : [];

  const saveMut = useMutation({
    mutationFn: async () => {
      if (!settings) throw new Error("Configuração ainda não carregou.");
      if (errors.length) throw new Error(errors.join(" "));
      await saveSettings({
        data: {
          email: normalizedChannel(settings.email),
          whatsapp: normalizedChannel(settings.whatsapp),
          push: normalizedChannel(settings.push),
          frequencyCapMax: settings.frequencyCapMax,
          frequencyCapDays: settings.frequencyCapDays,
        },
      });
    },
    onSuccess: () => {
      onNotice(
        "Configuração de provedores salva. Isso não conecta adapter nenhum: canal externo continua sem entregar até a homologação.",
      );
      setDraft(null);
      invalidate();
    },
    onError: (e) => onNotice(errText(e)),
  });

  const patch = (p: Partial<CrmProviderSettings>) => {
    if (settings) setDraft({ ...settings, ...p });
  };
  const patchChannel = (key: ExternalProviderKey, p: Partial<ChannelProviderSettings>) => {
    if (settings) setDraft({ ...settings, [key]: { ...settings[key], ...p } });
  };

  return (
    <AdminCard
      title="Canais de notificação e marketing"
      description="Provedor por canal externo (e-mail, WhatsApp e push). Dentro da conta (in-app) é interno, envia de verdade e não depende de provedor. Aviso de pedido (transacional) é separado de campanha de marketing."
    >
      {query.isLoading ? (
        <AdminLoading label="Carregando canais…" />
      ) : query.isError ? (
        <AdminError message={errText(query.error)} onRetry={() => void query.refetch()} />
      ) : settings ? (
        <div className="space-y-4">
          {!settings.adapterConfigured && (
            <p
              role="alert"
              className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm"
            >
              Adapter de envio externo não configurado: {settings.warning} Senha/chave de provedor
              nunca é digitada aqui, só o nome da referência do segredo guardado no servidor.
            </p>
          )}

          {EXTERNAL_PROVIDER_CHANNELS.map(({ key, text }) => {
            const channel = settings[key];
            return (
              <fieldset key={key} className="rounded-md border border-border p-3">
                <legend className="px-1 text-sm font-semibold">{text}</legend>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="flex items-center gap-2 text-sm sm:col-span-2">
                    <input
                      type="checkbox"
                      checked={channel.enabled}
                      onChange={(e) => patchChannel(key, { enabled: e.target.checked })}
                    />
                    Canal ligado na configuração
                    <span className="text-muted-foreground">
                      (exige provedor e secret_ref; não substitui a homologação do adapter)
                    </span>
                  </label>
                  <label className={label}>
                    Provedor
                    <input
                      className={input}
                      placeholder="Slug do serviço, ex.: resend"
                      autoComplete="off"
                      value={channel.provider ?? ""}
                      onChange={(e) => patchChannel(key, { provider: e.target.value || null })}
                    />
                    <span className={hint}>Slug minúsculo: letras, números, _ e -.</span>
                  </label>
                  <label className={label}>
                    secret_ref (só o nome da referência)
                    <input
                      className={input}
                      placeholder={`Ex.: CRM_${key.toUpperCase()}_API_KEY`}
                      autoComplete="off"
                      value={channel.secretRef ?? ""}
                      onChange={(e) => patchChannel(key, { secretRef: e.target.value || null })}
                    />
                    <span className={hint}>
                      MAIÚSCULAS, números e _. Nunca cole a chave/senha aqui; o valor fica no
                      servidor.
                    </span>
                  </label>
                </div>
              </fieldset>
            );
          })}

          <fieldset>
            <legend className="text-sm font-semibold">Teto de frequência de marketing</legend>
            <div className="mt-2 grid gap-3 sm:grid-cols-2">
              <label className={label}>
                Máximo por cliente na janela
                <input
                  className={input}
                  type="number"
                  min={1}
                  max={100}
                  step={1}
                  value={settings.frequencyCapMax}
                  onChange={(e) => patch({ frequencyCapMax: Number(e.target.value) })}
                />
                <span className={hint}>De 1 a 100 entregas de marketing por cliente.</span>
              </label>
              <label className={label}>
                Janela (dias)
                <input
                  className={input}
                  type="number"
                  min={0}
                  max={365}
                  step={1}
                  value={settings.frequencyCapDays}
                  onChange={(e) => patch({ frequencyCapDays: Number(e.target.value) })}
                />
                <span className={hint}>0 desliga o teto (sem limite de frequência).</span>
              </label>
            </div>
          </fieldset>

          {errors.length > 0 && (
            <p role="alert" className="text-sm text-destructive">
              {errors.join(" ")}
            </p>
          )}

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={btn}
              disabled={saveMut.isPending || draft == null || errors.length > 0}
              onClick={() => saveMut.mutate()}
            >
              {saveMut.isPending ? "Salvando…" : "Salvar canais"}
            </button>
            {draft != null && (
              <button type="button" className={btn2} onClick={() => setDraft(null)}>
                Descartar alterações
              </button>
            )}
          </div>
          {settings.updatedAt && (
            <p className={hint}>Última alteração: {fmtDate(settings.updatedAt)}</p>
          )}
        </div>
      ) : null}
    </AdminCard>
  );
}

// ---------------------------------------------------------------------------
// Atendimento (tickets): campos reais, nota interna só da equipe
// ---------------------------------------------------------------------------

function SupportSection({ onNotice }: { onNotice: (m: string) => void }) {
  const { user } = useAuth();
  const list = useServerFn(listSupportTicketsAdmin);
  const getDetail = useServerFn(getSupportTicketAdmin);
  const update = useServerFn(updateSupportTicketAdmin);
  const reply = useServerFn(replySupportTicketAdmin);
  const invalidate = useInvalidateCrm();

  const [statusFilter, setStatusFilter] = useState("");
  const [priorityFilter, setPriorityFilter] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [replyBody, setReplyBody] = useState("");
  const [internalNote, setInternalNote] = useState("");
  const [assigneeInput, setAssigneeInput] = useState("");

  const query = useQuery({
    queryKey: ["admin", "crm", "tickets", statusFilter, priorityFilter, categoryFilter, search],
    queryFn: () =>
      list({
        data: {
          status: (statusFilter || null) as TicketStatus | null,
          priority: (priorityFilter || null) as TicketPriority | null,
          category: (categoryFilter || null) as TicketCategory | null,
          search: search || null,
          limit: 50,
          offset: 0,
        },
      }),
  });
  const detailQ = useQuery({
    queryKey: ["admin", "crm", "ticket", selectedId],
    enabled: selectedId != null,
    queryFn: () => getDetail({ data: { id: selectedId ?? "" } }),
  });
  const selected: SupportTicket | null =
    detailQ.data?.ticket ?? (query.data?.tickets ?? []).find((t) => t.id === selectedId) ?? null;

  const updateMut = useMutation({
    mutationFn: (args: {
      id: string;
      status?: TicketStatus | null;
      priority?: TicketPriority | null;
      assignedTo?: string | null;
      internalNote?: string | null;
    }) => update({ data: args }),
    onSuccess: () => {
      onNotice("Atendimento atualizado.");
      invalidate();
    },
    onError: (e) => onNotice(errText(e)),
  });
  const replyMut = useMutation({
    mutationFn: async () => {
      if (!selected) throw new Error("Escolha um atendimento.");
      if (!replyBody.trim()) throw new Error("Escreva a resposta antes de enviar.");
      return reply({
        data: { id: selected.id, body: replyBody.trim(), idempotencyKey: idempotencyKey() },
      });
    },
    onSuccess: (result) => {
      onNotice(
        result.duplicate
          ? "Resposta já registrada (nada duplicado)."
          : "Resposta enviada ao cliente.",
      );
      setReplyBody("");
      invalidate();
    },
    onError: (e) => onNotice(errText(e)),
  });

  const statusOptions = selected
    ? [selected.status, ...allowedTicketTransitions(selected.status, "staff")]
    : TICKET_STATUSES;

  return (
    <div className="space-y-4">
      <AdminCard title="Atendimentos">
        <form
          className="mb-3 flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            setSearch(searchInput.trim());
          }}
        >
          <label>
            <span className="sr-only">Filtrar por status</span>
            <select
              className={input}
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
            >
              <option value="">Todos os status</option>
              {TICKET_STATUSES.map((k) => (
                <option key={k} value={k}>
                  {TICKET_STATUS_LABELS[k]}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className="sr-only">Filtrar por prioridade</span>
            <select
              className={input}
              value={priorityFilter}
              onChange={(e) => setPriorityFilter(e.target.value)}
            >
              <option value="">Todas as prioridades</option>
              {TICKET_PRIORITIES.map((k) => (
                <option key={k} value={k}>
                  {TICKET_PRIORITY_LABELS[k]}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className="sr-only">Filtrar por categoria</span>
            <select
              className={input}
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
            >
              <option value="">Todas as categorias</option>
              {TICKET_CATEGORIES.map((k) => (
                <option key={k} value={k}>
                  {TICKET_CATEGORY_LABELS[k]}
                </option>
              ))}
            </select>
          </label>
          <label className="min-w-48 flex-1">
            <span className="sr-only">Buscar atendimento pelo assunto</span>
            <input
              className={input}
              placeholder="Buscar pelo assunto…"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
            />
          </label>
          <button type="submit" className={btn2}>
            Buscar
          </button>
        </form>

        {query.isLoading ? (
          <AdminLoading label="Carregando atendimentos…" />
        ) : query.isError ? (
          <AdminError message={errText(query.error)} onRetry={() => void query.refetch()} />
        ) : query.data && query.data.tickets.length === 0 ? (
          <AdminEmpty
            title="Nenhum atendimento"
            description="Nada neste filtro. Quando um cliente pedir ajuda, aparece aqui."
          />
        ) : (
          <ul className="divide-y divide-border">
            {(query.data?.tickets ?? []).map((t) => (
              <li key={t.id} className="py-3">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <button
                    type="button"
                    className="text-left font-medium underline-offset-2 hover:underline"
                    aria-expanded={selectedId === t.id}
                    onClick={() => setSelectedId(selectedId === t.id ? null : t.id)}
                  >
                    {t.subject}
                  </button>
                  <span className="flex gap-1.5">
                    <span className={badge}>{TICKET_STATUS_LABELS[t.status]}</span>
                    <span className={badge}>
                      Prioridade {TICKET_PRIORITY_LABELS[t.priority].toLowerCase()}
                    </span>
                  </span>
                </div>
                <p className="mt-0.5 break-all text-sm text-muted-foreground">
                  {TICKET_CATEGORY_LABELS[t.category]} · cliente {t.customerUserId}
                  {t.orderId && ` · pedido ${t.orderId}`}
                  {` · aberto em ${fmtDate(t.createdAt)}`}
                  {t.lastMessageAt && ` · última mensagem ${fmtDate(t.lastMessageAt)}`}
                  {t.resolvedAt && ` · resolvido em ${fmtDate(t.resolvedAt)}`}
                  {t.assignedTo ? ` · responsável: ${t.assignedTo}` : " · sem responsável"}
                </p>
              </li>
            ))}
          </ul>
        )}
      </AdminCard>

      {selectedId && (
        <AdminCard
          title={selected?.subject ?? "Atendimento"}
          description={
            selected
              ? `${TICKET_CATEGORY_LABELS[selected.category]} · cliente ${selected.customerUserId}${selected.orderId ? ` · pedido ${selected.orderId}` : ""}`
              : undefined
          }
        >
          {detailQ.isLoading ? (
            <AdminLoading label="Carregando conversa…" rows={2} />
          ) : detailQ.isError ? (
            <AdminError message={errText(detailQ.error)} onRetry={() => void detailQ.refetch()} />
          ) : selected ? (
            <>
              <div className="grid gap-3 sm:grid-cols-3">
                <label className={label}>
                  Status
                  <select
                    className={input}
                    value={selected.status}
                    disabled={updateMut.isPending}
                    onChange={(e) =>
                      updateMut.mutate({ id: selected.id, status: e.target.value as TicketStatus })
                    }
                  >
                    {statusOptions.map((k) => (
                      <option key={k} value={k}>
                        {TICKET_STATUS_LABELS[k]}
                      </option>
                    ))}
                  </select>
                  <span className={hint}>Só transições permitidas para a equipe.</span>
                </label>
                <label className={label}>
                  Prioridade
                  <select
                    className={input}
                    value={selected.priority}
                    disabled={updateMut.isPending}
                    onChange={(e) =>
                      updateMut.mutate({
                        id: selected.id,
                        priority: e.target.value as TicketPriority,
                      })
                    }
                  >
                    {TICKET_PRIORITIES.map((k) => (
                      <option key={k} value={k}>
                        {TICKET_PRIORITY_LABELS[k]}
                      </option>
                    ))}
                  </select>
                </label>
                <div>
                  <span className={label}>Responsável</span>
                  <p className="mt-1 break-all text-sm text-muted-foreground">
                    {selected.assignedTo ?? "Ninguém ainda"}
                  </p>
                  <div className="mt-1 flex flex-wrap gap-2">
                    {user?.id && selected.assignedTo !== user.id && (
                      <button
                        type="button"
                        className={btn2}
                        disabled={updateMut.isPending}
                        onClick={() => updateMut.mutate({ id: selected.id, assignedTo: user.id })}
                      >
                        Atribuir a mim
                      </button>
                    )}
                    {selected.assignedTo && (
                      <button
                        type="button"
                        className={btn2}
                        disabled={updateMut.isPending}
                        onClick={() => updateMut.mutate({ id: selected.id, assignedTo: null })}
                      >
                        Tirar responsável
                      </button>
                    )}
                  </div>
                </div>
              </div>
              <form
                className="mt-3 flex flex-wrap gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  const assignedTo = assigneeInput.trim();
                  if (!UUID_RE.test(assignedTo)) {
                    onNotice(
                      "Responsável inválido: informe o ID (UUID) de funcionário ativo ou admin.",
                    );
                    return;
                  }
                  updateMut.mutate(
                    { id: selected.id, assignedTo },
                    { onSuccess: () => setAssigneeInput("") },
                  );
                }}
              >
                <label className="min-w-56 flex-1">
                  <span className="sr-only">ID do funcionário responsável</span>
                  <input
                    className={input}
                    placeholder="Atribuir pelo ID (UUID) do funcionário…"
                    value={assigneeInput}
                    onChange={(e) => setAssigneeInput(e.target.value)}
                  />
                </label>
                <button
                  type="submit"
                  className={btn2}
                  disabled={updateMut.isPending || !assigneeInput.trim()}
                >
                  Atribuir
                </button>
              </form>

              <h3 className="mt-5 text-sm font-semibold">Conversa</h3>
              {(detailQ.data?.messages ?? []).length === 0 ? (
                <p className="mt-1 text-sm text-muted-foreground">Sem mensagens registradas.</p>
              ) : (
                <ul className="mt-2 space-y-2">
                  {(detailQ.data?.messages ?? []).map((m) => (
                    <li
                      key={m.id}
                      className={`rounded-lg border p-3 text-sm ${
                        m.isInternal ? "border-dashed border-border bg-muted" : "border-border"
                      }`}
                    >
                      <p className="text-xs text-muted-foreground">
                        {m.isInternal
                          ? "Nota interna (cliente não vê)"
                          : m.authorRole === "staff"
                            ? "Loja"
                            : "Cliente"}
                        {m.createdAt && ` · ${fmtDate(m.createdAt)}`}
                      </p>
                      <p className="mt-1 whitespace-pre-wrap">{m.body}</p>
                    </li>
                  ))}
                </ul>
              )}

              {selected.status === "closed" ? (
                <p className="mt-4 rounded-md border border-border bg-muted px-3 py-2 text-sm">
                  Chamado fechado não aceita resposta nem nota interna. Reabra pelo status acima
                  para voltar a responder.
                </p>
              ) : (
                <>
                  <form
                    className="mt-4 space-y-2"
                    onSubmit={(e) => {
                      e.preventDefault();
                      replyMut.mutate();
                    }}
                  >
                    <label className={label}>
                      Responder ao cliente
                      <textarea
                        className={input}
                        rows={3}
                        maxLength={4000}
                        value={replyBody}
                        onChange={(e) => setReplyBody(e.target.value)}
                        placeholder="Escreva a resposta que o cliente vai ler…"
                      />
                    </label>
                    <button
                      type="submit"
                      className={btn}
                      disabled={replyMut.isPending || !replyBody.trim()}
                    >
                      {replyMut.isPending ? "Enviando…" : "Enviar resposta"}
                    </button>
                  </form>

                  <form
                    className="mt-4 space-y-2"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (!internalNote.trim()) return;
                      updateMut.mutate(
                        { id: selected.id, internalNote: internalNote.trim() },
                        { onSuccess: () => setInternalNote("") },
                      );
                    }}
                  >
                    <label className={label}>
                      Nota interna (o cliente não vê)
                      <textarea
                        className={input}
                        rows={2}
                        maxLength={4000}
                        value={internalNote}
                        onChange={(e) => setInternalNote(e.target.value)}
                        placeholder="Só a equipe vê esta nota…"
                      />
                    </label>
                    <button
                      type="submit"
                      className={btn2}
                      disabled={updateMut.isPending || !internalNote.trim()}
                    >
                      Salvar nota interna
                    </button>
                  </form>
                </>
              )}
            </>
          ) : null}
        </AdminCard>
      )}
    </div>
  );
}
