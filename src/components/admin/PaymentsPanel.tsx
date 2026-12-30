import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Loading } from "@/components/Loading";
import { formatBRL } from "@/data/products";
import {
  exportReconciliationCsv,
  getPaymentConfig,
  getReconciliationReport,
  listPaymentEvents,
  listRefunds,
  listTransactions,
  manualConfirmPresencial,
  requestRefund,
  updatePaymentConfig,
  type PaymentConfigView,
  type PaymentEventRow,
  type PaymentRefundRow,
  type PaymentTransactionRow,
  type PaymentTransactionsSummary,
  type ReconciliationEntryRow,
  type ReconciliationSummary,
} from "@/lib/payment.functions";

/**
 * Painel de Pagamentos e conciliação (Fase 24) — aba do /admin.
 * Contrato em docs/FASE24-PAGAMENTOS-CONCILIACAO.md; servidor em
 * `@/lib/payment.functions` (requireSupabaseAuth + has_role(admin) +
 * RLS, sem service role).
 *
 * ESTADO REAL: PAGAMENTOS ONLINE DESATIVADOS. Nenhum provedor
 * (Mercado Pago, Asaas ou outro) está conectado, selecionado ou
 * homologado, e não há credencial cadastrada. Marcar um método online
 * aqui grava só a preferência — ele continua bloqueado e o cliente não
 * o vê como forma de pagamento. O que funciona (com a migration 0015
 * aplicada) é o presencial: confirmação manual na entrega/retirada,
 * registro de solicitação de reembolso (sem executar estorno) e a
 * leitura/exportação da conciliação.
 *
 * Nada é simulado: sem a 0015 o servidor falha com a mensagem da
 * migration e esta tela mostra o erro real, sem números inventados.
 * Segredo nunca é pedido aqui: só o NOME da referência (`secret_ref`).
 */

const input = "w-full rounded-md border border-input bg-background px-3 py-2 text-sm";
const btn =
  "rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50";
const btn2 =
  "inline-flex items-center gap-1 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50";
const card = "rounded-xl border border-border bg-card p-4";
const th = "p-2 font-semibold";
const td = "p-2";

type ServerCall = (args: { data: Record<string, unknown> }) => Promise<unknown>;

const ONLINE_METHODS: [string, string][] = [
  ["pix_online", "Pix online"],
  ["card_online", "Cartão online"],
];
const PRESENCIAL_METHODS: [string, string][] = [
  ["cash", "Dinheiro"],
  ["card_on_delivery", "Cartão na entrega/retirada"],
  ["pix", "Pix na entrega/retirada"],
];
const REFUND_REASONS: [string, string][] = [
  ["customer_request", "Pedido do cliente"],
  ["order_cancelled", "Pedido cancelado"],
  ["duplicate_charge", "Cobrança duplicada"],
  ["amount_error", "Valor errado"],
  ["product_issue", "Problema com o produto"],
  ["other", "Outro"],
];
const REFUND_REASON_LABEL: Record<string, string> = Object.fromEntries(REFUND_REASONS);
const METHOD_LABEL: Record<string, string> = Object.fromEntries([
  ...ONLINE_METHODS,
  ...PRESENCIAL_METHODS,
]);
const isPresencial = (method: string) => PRESENCIAL_METHODS.some(([k]) => k === method);

const STATUS_LABEL: Record<string, string> = {
  pending: "Pendente",
  processing: "Processando",
  authorized: "Autorizado",
  paid: "Pago",
  failed: "Falhou",
  expired: "Expirado",
  cancelled: "Cancelado",
  partially_refunded: "Reembolsado parcial",
  refunded: "Reembolsado",
  disputed: "Em disputa (chargeback)",
  requested: "Solicitado (não executado)",
  succeeded: "Concluído",
  matched: "Conciliado",
  divergent: "Divergente",
  resolved: "Resolvido",
  ignored: "Ignorado",
};

const errText = (e: unknown): string =>
  e instanceof Error ? e.message : typeof e === "string" ? e : "Erro inesperado.";
const brl = (cents: number | null | undefined) => (cents == null ? "—" : formatBRL(cents / 100));
const when = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString("pt-BR") : "—";
const shortId = (id: string | null | undefined) => (id ? id.slice(0, 8) : "—");

type TransactionsResult = {
  items: PaymentTransactionRow[];
  total: number;
  summary: PaymentTransactionsSummary;
  summary_truncated: boolean;
};
type RefundsResult = {
  items: PaymentRefundRow[];
  total: number;
  requested_cents: number;
  completed_cents: number;
};
type ReconciliationResult = {
  items: ReconciliationEntryRow[];
  total: number;
  summary: ReconciliationSummary;
  summary_truncated: boolean;
};
type EventsResult = { items: PaymentEventRow[]; total: number };

export function PaymentsPanel({ initialFocus }: { initialFocus?: string } = {}) {
  const qc = useQueryClient();
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const callConfig = useServerFn(getPaymentConfig) as unknown as ServerCall;
  const callSaveConfig = useServerFn(updatePaymentConfig) as unknown as ServerCall;
  const callTransactions = useServerFn(listTransactions) as unknown as ServerCall;
  const callConfirm = useServerFn(manualConfirmPresencial) as unknown as ServerCall;
  const callRefund = useServerFn(requestRefund) as unknown as ServerCall;
  const callRefunds = useServerFn(listRefunds) as unknown as ServerCall;
  const callReconciliation = useServerFn(getReconciliationReport) as unknown as ServerCall;
  const callExport = useServerFn(exportReconciliationCsv) as unknown as ServerCall;
  const callEvents = useServerFn(listPaymentEvents) as unknown as ServerCall;

  // Filtros da tabela de transações / conciliação (período compartilhado).
  const [status, setStatus] = useState("");
  const [method, setMethod] = useState("");
  const [onlyPending, setOnlyPending] = useState(initialFocus === "conciliacao");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const period = {
    ...(from ? { from: new Date(`${from}T00:00:00`).toISOString() } : {}),
    ...(to ? { to: new Date(`${to}T23:59:59`).toISOString() } : {}),
  };

  const configQuery = useQuery({
    queryKey: ["admin", "payments", "config"],
    queryFn: async () => (await callConfig({ data: {} })) as { config: PaymentConfigView },
    retry: false,
  });
  const config = configQuery.data?.config;

  const transactionsQuery = useQuery({
    queryKey: ["admin", "payments", "transactions", status, method, onlyPending, from, to],
    queryFn: async () =>
      (await callTransactions({
        data: {
          ...period,
          ...(onlyPending ? { only_pending: true } : status ? { status } : {}),
          ...(method ? { method } : {}),
          limit: 100,
        },
      })) as TransactionsResult,
    retry: false,
  });

  const refundsQuery = useQuery({
    queryKey: ["admin", "payments", "refunds", from, to],
    queryFn: async () => (await callRefunds({ data: { ...period, limit: 100 } })) as RefundsResult,
    retry: false,
  });

  const reconciliationQuery = useQuery({
    queryKey: ["admin", "payments", "reconciliation", from, to],
    queryFn: async () =>
      (await callReconciliation({ data: { ...period, limit: 100 } })) as ReconciliationResult,
    retry: false,
  });

  const eventsQuery = useQuery({
    queryKey: ["admin", "payments", "events"],
    queryFn: async () => (await callEvents({ data: { limit: 20 } })) as EventsResult,
    retry: false,
  });

  // Formulário de métodos/segredo (sincroniza quando a config carrega/muda).
  const [enabledMethods, setEnabledMethods] = useState<string[]>([]);
  const [secretRef, setSecretRef] = useState("");
  const [webhookSecretRef, setWebhookSecretRef] = useState("");
  useEffect(() => {
    if (!config) return;
    setEnabledMethods(config.enabled_methods);
    setSecretRef(config.secret_ref ?? "");
    setWebhookSecretRef(config.webhook_secret_ref ?? "");
  }, [config?.id, config?.updated_at]); // eslint-disable-line react-hooks/exhaustive-deps

  const refresh = () => void qc.invalidateQueries({ queryKey: ["admin", "payments"] });
  const done = (text: string) => {
    setNotice({ kind: "ok", text });
    refresh();
  };
  const fail = (e: unknown) => setNotice({ kind: "err", text: errText(e) });

  const saveConfig = useMutation({
    mutationFn: async () =>
      (await callSaveConfig({
        data: {
          enabled_methods: enabledMethods,
          secret_ref: secretRef.trim() ? secretRef.trim() : null,
          webhook_secret_ref: webhookSecretRef.trim() ? webhookSecretRef.trim() : null,
        },
      })) as { message: string; audit_recorded: boolean },
    onSuccess: (r) =>
      done(
        r.message +
          (r.audit_recorded ? "" : " Atenção: a auditoria desta alteração não foi registrada."),
      ),
    onError: fail,
  });

  const confirmPresencial = useMutation({
    mutationFn: async (tx: PaymentTransactionRow) =>
      // Schema é .strict() e o valor vem do pedido no servidor:
      // enviar amount_cents aqui fazia a confirmação falhar sempre.
      (await callConfirm({ data: { transaction_id: tx.id, method: tx.method } })) as {
        message: string;
      },
    onSuccess: (r) => done(r.message),
    onError: fail,
  });

  // Solicitação de reembolso (registra, não executa).
  const [counted, setCounted] = useState<Record<string, string>>({});
  const [closingResponsible, setClosingResponsible] = useState("");
  const [refundFor, setRefundFor] = useState<PaymentTransactionRow | null>(null);
  const [refundAmount, setRefundAmount] = useState("");
  const [refundReason, setRefundReason] = useState("customer_request");
  const [refundNote, setRefundNote] = useState("");
  // Chave única por tentativa de reembolso: determinística
  // (tx+valor+motivo) bloquearia um segundo reembolso legítimo igual
  // ao primeiro. Nova chave a cada abertura do formulário e após
  // cada registro concluído; retry da MESMA tentativa reaproveita.
  const [refundKey, setRefundKey] = useState("");
  const newRefundKey = () => `refund-request:${crypto.randomUUID()}`;
  const requestRefundMut = useMutation({
    mutationFn: async () => {
      if (!refundFor) throw new Error("Selecione a transação do reembolso.");
      const amount = Math.round(Number(refundAmount.replace(/\./g, "").replace(",", ".")) * 100);
      if (!Number.isFinite(amount) || amount <= 0)
        throw new Error("Informe um valor de reembolso válido.");
      return (await callRefund({
        data: {
          transaction_id: refundFor.id,
          amount_cents: amount,
          reason: refundReason,
          ...(refundNote.trim() ? { note: refundNote.trim() } : {}),
          idempotency_key: refundKey || newRefundKey(),
        },
      })) as { message: string };
    },
    onSuccess: (r) => {
      done(r.message);
      setRefundKey(newRefundKey());
      setRefundFor(null);
      setRefundAmount("");
      setRefundReason("customer_request");
      setRefundNote("");
    },
    onError: fail,
  });

  const exportCsv = useMutation({
    mutationFn: async () =>
      (await callExport({ data: { ...period } })) as {
        filename: string;
        csv: string;
        rows: number;
        truncated: boolean;
      },
    onSuccess: (r) => {
      const url = URL.createObjectURL(new Blob([r.csv], { type: "text/csv;charset=utf-8" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = r.filename;
      a.click();
      URL.revokeObjectURL(url);
      done(
        `CSV de conciliação exportado (${r.rows} linha(s))` +
          (r.truncated
            ? " — atenção: exportação truncada no limite de 10.000 linhas, refine o período."
            : "."),
      );
    },
    onError: fail,
  });

  const summary = transactionsQuery.data?.summary;
  const recon = reconciliationQuery.data?.summary;
  const toggleMethod = (id: string) =>
    setEnabledMethods((cur) => (cur.includes(id) ? cur.filter((m) => m !== id) : [...cur, id]));

  const errorBox = (label: string, error: unknown, retry: () => void) => (
    <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
      <strong>{label} indisponível neste ambiente.</strong> Erro real do servidor: {errText(error)}
      <button type="button" className={`${btn2} ml-3`} onClick={retry}>
        Tentar de novo
      </button>
    </div>
  );

  const stat = (label: string, value: string, hint?: string) => (
    <div className="rounded-lg border border-border bg-background p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-lg font-semibold">{value}</p>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );

  return (
    <div className="space-y-4">
      <div>
        <h2 className="font-semibold">Pagamentos e conciliação</h2>
        <p className="text-sm text-muted-foreground">
          Transações, pendências, taxas, reembolsos e conciliação da loja. Valores sempre do
          servidor, em centavos; nada aqui é estimado.
        </p>
      </div>

      <div
        role="alert"
        className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive"
      >
        <strong>PAGAMENTOS ONLINE DESATIVADOS — sem provedor conectado.</strong> Nenhum provedor
        (Mercado Pago, Asaas ou outro) foi selecionado, contratado ou homologado, e não há
        credencial cadastrada. Pix online e cartão online <strong>não</strong> estão disponíveis
        para o cliente e nenhuma cobrança online é criada. Marcar um método online abaixo grava
        apenas a preferência para a ativação futura. Hoje o pagamento é presencial
        (entrega/retirada), confirmado manualmente pelo admin.
      </div>

      {notice && (
        <p
          role="alert"
          className={`rounded-md border p-3 text-sm ${
            notice.kind === "ok"
              ? "border-primary/40 bg-accent text-accent-foreground"
              : "border-destructive/40 bg-destructive/10 text-destructive"
          }`}
        >
          {notice.text}
        </p>
      )}

      <section className={card} aria-label="Resumo de pagamentos">
        <h3 className="mb-3 font-semibold">Resumo do período</h3>
        {transactionsQuery.isLoading && (
          <Loading label="Carregando transações..." className="justify-center py-6" />
        )}
        {transactionsQuery.isError &&
          errorBox("Transações", transactionsQuery.error, () => void transactionsQuery.refetch())}
        {summary && (
          <>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {stat("Pendentes", `${summary.pending_count}`, brl(summary.pending_cents))}
              {stat(
                "Bruto (pagos)",
                brl(summary.gross_cents),
                `${summary.paid_count} transação(ões)`,
              )}
              {stat("Taxas", brl(summary.fee_cents))}
              {stat("Líquido", brl(summary.net_cents))}
              {stat(
                "Falhas/expirados",
                `${summary.failed_count}`,
                summary.disputed_count ? `${summary.disputed_count} em disputa` : undefined,
              )}
              {stat("Estornado (transações)", brl(summary.refunded_cents))}
              {stat(
                "Reembolsos solicitados (lista)",
                refundsQuery.data ? brl(refundsQuery.data.requested_cents) : "—",
                "solicitado ≠ estornado",
              )}
              {stat(
                "Reembolsos concluídos (lista)",
                refundsQuery.data ? brl(refundsQuery.data.completed_cents) : "—",
              )}
              {stat("Transações no período", `${summary.total_count}`)}
            </div>
            {transactionsQuery.data?.summary_truncated && (
              <p className="mt-2 text-xs text-destructive">
                Resumo truncado em 10.000 transações: refine o período para números exatos.
              </p>
            )}
          </>
        )}
      </section>

      <section className={card} aria-label="Fechamento presencial por método">
        <h3 className="mb-1 font-semibold">Fechamento presencial por método</h3>
        <p className="mb-3 text-sm text-muted-foreground">
          Esperado = confirmado como pago no período menos o já devolvido, por método. Informe o
          contado na gaveta/maquininha para ver a divergência. Esta conferência não grava nada —
          copie o fechamento para onde a loja registra; quem confirmou cada recebimento fica na
          auditoria abaixo.
        </p>
        {!summary ? (
          <p className="text-sm text-muted-foreground">
            Sem resumo do servidor, não há fechamento para conferir.
          </p>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-muted text-left">
                  <tr>
                    <th scope="col" className={th}>
                      Método
                    </th>
                    <th scope="col" className={th}>
                      Esperado
                    </th>
                    <th scope="col" className={th}>
                      Detalhe
                    </th>
                    <th scope="col" className={th}>
                      Contado (R$)
                    </th>
                    <th scope="col" className={th}>
                      Divergência
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {summary.presencial_closing.map((c) => {
                    const countedCents = counted[c.method]?.trim()
                      ? Math.round(
                          Number(counted[c.method]!.replace(/\./g, "").replace(",", ".")) * 100,
                        )
                      : null;
                    const divergence =
                      countedCents != null && Number.isFinite(countedCents)
                        ? countedCents - c.expectedCents
                        : null;
                    return (
                      <tr key={c.method} className="border-t border-border">
                        <td className={td}>{METHOD_LABEL[c.method] ?? c.method}</td>
                        <td className={`${td} font-semibold`}>{brl(c.expectedCents)}</td>
                        <td className={td}>
                          {c.paidCount} pago(s) · bruto {brl(c.grossCents)}
                          {c.refundedCents > 0 ? ` · devolvido ${brl(c.refundedCents)}` : ""}
                          {c.changeGivenCents > 0
                            ? ` · troco entregue ${brl(c.changeGivenCents)}`
                            : ""}
                          {c.pendingCount > 0
                            ? ` · ${c.pendingCount} pendente(s) ${brl(c.pendingCents)} fora do esperado`
                            : ""}
                        </td>
                        <td className={td}>
                          <input
                            className={`${input} w-32`}
                            inputMode="decimal"
                            placeholder="0,00"
                            value={counted[c.method] ?? ""}
                            onChange={(e) =>
                              setCounted((cur) => ({ ...cur, [c.method]: e.target.value }))
                            }
                            aria-label={`Valor contado em ${METHOD_LABEL[c.method] ?? c.method}`}
                          />
                        </td>
                        <td className={td}>
                          {divergence == null ? (
                            <span className="text-muted-foreground">informe a contagem</span>
                          ) : divergence === 0 ? (
                            <span className="font-semibold text-emerald-600">bateu</span>
                          ) : (
                            <span className="font-semibold text-destructive">
                              {divergence > 0 ? "sobrou " : "faltou "}
                              {brl(Math.abs(divergence))}
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="mt-3 flex flex-wrap items-end gap-2">
              <label className="text-xs font-medium">
                Responsável pela contagem
                <input
                  className={`${input} mt-1 w-56`}
                  value={closingResponsible}
                  onChange={(e) => setClosingResponsible(e.target.value)}
                  placeholder="Nome de quem contou"
                />
              </label>
              <button
                type="button"
                className={btn2}
                onClick={() => {
                  const lines = summary.presencial_closing.map((c) => {
                    const countedCents = counted[c.method]?.trim()
                      ? Math.round(
                          Number(counted[c.method]!.replace(/\./g, "").replace(",", ".")) * 100,
                        )
                      : null;
                    const divergence =
                      countedCents != null && Number.isFinite(countedCents)
                        ? countedCents - c.expectedCents
                        : null;
                    return `${METHOD_LABEL[c.method] ?? c.method}: esperado ${brl(c.expectedCents)}, contado ${countedCents == null ? "não informado" : brl(countedCents)}, divergência ${divergence == null ? "—" : brl(divergence)}${c.changeGivenCents > 0 ? `, troco entregue ${brl(c.changeGivenCents)}` : ""}`;
                  });
                  const text =
                    `Fechamento presencial ${from || "início"} a ${to || "hoje"} — responsável: ${closingResponsible.trim() || "não informado"}\n` +
                    lines.join("\n");
                  void navigator.clipboard
                    .writeText(text)
                    .then(() => setNotice({ kind: "ok", text: "Fechamento copiado." }))
                    .catch(() =>
                      setNotice({ kind: "err", text: "Não foi possível copiar o fechamento." }),
                    );
                }}
              >
                Copiar fechamento
              </button>
              {transactionsQuery.data?.summary_truncated && (
                <span className="text-xs text-destructive">
                  Resumo truncado: refine o período antes de fechar.
                </span>
              )}
            </div>
          </>
        )}
      </section>

      <section className={card} aria-label="Transações">
        <div className="mb-3 flex flex-wrap items-end gap-2">
          <h3 className="font-semibold">
            Transações{transactionsQuery.data ? ` (${transactionsQuery.data.total})` : ""}
          </h3>
          <label className="ml-auto text-xs font-medium">
            De
            <input
              type="date"
              className={`${input} mt-1 w-40`}
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
          </label>
          <label className="text-xs font-medium">
            Até
            <input
              type="date"
              className={`${input} mt-1 w-40`}
              value={to}
              onChange={(e) => setTo(e.target.value)}
            />
          </label>
          <select
            className={`${input} w-44`}
            value={status}
            disabled={onlyPending}
            onChange={(e) => setStatus(e.target.value)}
            aria-label="Filtrar por status"
          >
            <option value="">Todos os status</option>
            {Object.entries(STATUS_LABEL)
              .slice(0, 10)
              .map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
          </select>
          <select
            className={`${input} w-52`}
            value={method}
            onChange={(e) => setMethod(e.target.value)}
            aria-label="Filtrar por método"
          >
            <option value="">Todos os métodos</option>
            {[...PRESENCIAL_METHODS, ...ONLINE_METHODS].map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </select>
          <label className="flex items-center gap-2 pb-2 text-sm">
            <input
              type="checkbox"
              checked={onlyPending}
              onChange={(e) => setOnlyPending(e.target.checked)}
            />
            Só pendentes
          </label>
        </div>

        {transactionsQuery.isSuccess &&
          (transactionsQuery.data.items.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Nenhuma transação neste filtro. Sem provedor online, só entram aqui os pagamentos
              presenciais registrados pelo checkout.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-muted text-left">
                  <tr>
                    <th scope="col" className={th}>
                      Criada em
                    </th>
                    <th scope="col" className={th}>
                      Pedido
                    </th>
                    <th scope="col" className={th}>
                      Método
                    </th>
                    <th scope="col" className={th}>
                      Status
                    </th>
                    <th scope="col" className={th}>
                      Bruto
                    </th>
                    <th scope="col" className={th}>
                      Taxa
                    </th>
                    <th scope="col" className={th}>
                      Líquido
                    </th>
                    <th scope="col" className={th}>
                      Ações
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {transactionsQuery.data.items.map((tx) => (
                    <tr key={tx.id} className="border-t border-border">
                      <td className={td}>{when(tx.created_at)}</td>
                      <td className={td} title={tx.order_id ?? undefined}>
                        {shortId(tx.order_id)}
                      </td>
                      <td className={td}>{METHOD_LABEL[tx.method] ?? tx.method}</td>
                      <td className={td}>{STATUS_LABEL[tx.status] ?? tx.status}</td>
                      <td className={td}>{brl(tx.amount_cents)}</td>
                      <td className={td}>{brl(tx.fee_cents)}</td>
                      <td className={td}>{brl(tx.net_cents)}</td>
                      <td className={td}>
                        <div className="flex flex-wrap gap-1.5">
                          {(tx.status === "pending" || tx.status === "processing") &&
                            isPresencial(tx.method) && (
                              <button
                                type="button"
                                className={btn2}
                                disabled={confirmPresencial.isPending}
                                onClick={() => {
                                  if (
                                    window.confirm(
                                      `Confirmar recebimento presencial de ${brl(tx.amount_cents)} (${METHOD_LABEL[tx.method] ?? tx.method})? Isso marca a transação como paga e fica registrado em auditoria.`,
                                    )
                                  )
                                    confirmPresencial.mutate(tx);
                                }}
                              >
                                Confirmar recebimento
                              </button>
                            )}
                          {(tx.status === "pending" || tx.status === "processing") &&
                            !isPresencial(tx.method) && (
                              <span className="text-xs text-muted-foreground">
                                Online: sem provedor, não confirmável manualmente.
                              </span>
                            )}
                          {(tx.status === "paid" || tx.status === "partially_refunded") && (
                            <button
                              type="button"
                              className={btn2}
                              onClick={() => {
                                setRefundFor(tx);
                                setRefundKey(newRefundKey());
                                // Saldo ainda não estornado, não o valor cheio:
                                // reembolso parcial anterior já saiu da transação.
                                const remaining = Math.max(
                                  0,
                                  tx.amount_cents - (tx.refunded_cents ?? 0),
                                );
                                setRefundAmount(String(remaining / 100).replace(".", ","));
                              }}
                            >
                              Solicitar reembolso
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}

        {refundFor && (
          <div className="mt-4 rounded-md border border-border p-3">
            <h4 className="mb-1 text-sm font-semibold">
              Solicitar reembolso — transação {shortId(refundFor.id)} ({brl(refundFor.amount_cents)}
              {(refundFor.refunded_cents ?? 0) > 0
                ? `, já devolvido ${brl(refundFor.refunded_cents)}, saldo ${brl(
                    Math.max(0, refundFor.amount_cents - refundFor.refunded_cents),
                  )}`
                : ""}
              )
            </h4>
            <p className="mb-3 text-xs text-muted-foreground">
              {isPresencial(refundFor.method)
                ? "Presencial: registra a devolução já feita manualmente ao cliente (fora de provedor)."
                : "Online: isto apenas registra a solicitação. Sem provedor conectado, nenhum valor é estornado ao cliente por este sistema."}
            </p>
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="text-xs font-medium">
                Valor (R$)
                <input
                  className={`${input} mt-1`}
                  inputMode="decimal"
                  value={refundAmount}
                  onChange={(e) => setRefundAmount(e.target.value)}
                />
              </label>
              <label className="text-xs font-medium">
                Motivo *
                <select
                  className={`${input} mt-1`}
                  value={refundReason}
                  onChange={(e) => setRefundReason(e.target.value)}
                >
                  {REFUND_REASONS.map(([k, l]) => (
                    <option key={k} value={k}>
                      {l}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-xs font-medium">
                Observação (opcional)
                <input
                  className={`${input} mt-1`}
                  maxLength={500}
                  value={refundNote}
                  onChange={(e) => setRefundNote(e.target.value)}
                  placeholder="Ex.: item faltante no pedido"
                />
              </label>
            </div>
            <div className="mt-3 flex gap-2">
              <button
                type="button"
                className={btn}
                disabled={requestRefundMut.isPending}
                onClick={() => requestRefundMut.mutate()}
              >
                {requestRefundMut.isPending ? "Registrando…" : "Registrar solicitação"}
              </button>
              <button type="button" className={btn2} onClick={() => setRefundFor(null)}>
                Cancelar
              </button>
            </div>
          </div>
        )}
      </section>

      <section className={card} aria-label="Reembolsos">
        <h3 className="mb-3 font-semibold">
          Reembolsos{refundsQuery.data ? ` (${refundsQuery.data.total})` : ""}
        </h3>
        {refundsQuery.isLoading && (
          <Loading label="Carregando reembolsos..." className="justify-center py-6" />
        )}
        {refundsQuery.isError &&
          errorBox("Reembolsos", refundsQuery.error, () => void refundsQuery.refetch())}
        {refundsQuery.isSuccess &&
          (refundsQuery.data.items.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Nenhuma solicitação de reembolso neste período.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-muted text-left">
                  <tr>
                    <th scope="col" className={th}>
                      Solicitado em
                    </th>
                    <th scope="col" className={th}>
                      Transação
                    </th>
                    <th scope="col" className={th}>
                      Valor
                    </th>
                    <th scope="col" className={th}>
                      Status
                    </th>
                    <th scope="col" className={th}>
                      Motivo
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {refundsQuery.data.items.map((r) => (
                    <tr key={r.id} className="border-t border-border">
                      <td className={td}>{when(r.requested_at)}</td>
                      <td className={td} title={r.transaction_id}>
                        {shortId(r.transaction_id)}
                      </td>
                      <td className={td}>{brl(r.amount_cents)}</td>
                      <td className={td}>{STATUS_LABEL[r.status] ?? r.status}</td>
                      <td className={td}>
                        {REFUND_REASON_LABEL[r.reason] ?? r.reason}
                        {r.note ? ` — ${r.note}` : ""}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
      </section>

      <section className={card} aria-label="Conciliação">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <h3 className="font-semibold">
            Conciliação{reconciliationQuery.data ? ` (${reconciliationQuery.data.total})` : ""}
          </h3>
          <button
            type="button"
            className={`${btn2} ml-auto`}
            disabled={exportCsv.isPending || reconciliationQuery.isError}
            onClick={() => exportCsv.mutate()}
          >
            {exportCsv.isPending ? "Exportando…" : "Exportar CSV do período"}
          </button>
        </div>
        {reconciliationQuery.isLoading && (
          <Loading label="Carregando conciliação..." className="justify-center py-6" />
        )}
        {reconciliationQuery.isError &&
          errorBox(
            "Conciliação",
            reconciliationQuery.error,
            () => void reconciliationQuery.refetch(),
          )}
        {recon && (
          <>
            <div className="mb-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {stat("Conciliados", `${recon.matched_count}`)}
              {stat(
                "Divergentes",
                `${recon.divergent_count}`,
                recon.resolved_count
                  ? `${recon.resolved_count} resolvido(s)/ignorado(s)`
                  : undefined,
              )}
              {stat(
                "Esperado × informado",
                `${brl(recon.expected_cents)} × ${brl(recon.reported_cents)}`,
              )}
              {stat("Diferença total", brl(recon.difference_cents))}
            </div>
            {reconciliationQuery.data?.summary_truncated && (
              <p className="mb-2 text-xs text-destructive">
                Resumo truncado em 10.000 linhas: refine o período para números exatos.
              </p>
            )}
            {reconciliationQuery.data && reconciliationQuery.data.items.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Nenhuma linha de conciliação neste período. Sem provedor online, não há extrato de
                provedor para conciliar; linhas só aparecem quando forem registradas no servidor.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-muted text-left">
                    <tr>
                      <th scope="col" className={th}>
                        Data
                      </th>
                      <th scope="col" className={th}>
                        Transação
                      </th>
                      <th scope="col" className={th}>
                        Status
                      </th>
                      <th scope="col" className={th}>
                        Tipo
                      </th>
                      <th scope="col" className={th}>
                        Esperado
                      </th>
                      <th scope="col" className={th}>
                        Informado
                      </th>
                      <th scope="col" className={th}>
                        Diferença
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {reconciliationQuery.data?.items.map((r) => (
                      <tr key={r.id} className="border-t border-border">
                        <td className={td}>{r.settlement_date ?? when(r.created_at)}</td>
                        <td className={td} title={r.transaction_id ?? undefined}>
                          {shortId(r.transaction_id)}
                        </td>
                        <td className={td}>{STATUS_LABEL[r.status] ?? r.status}</td>
                        <td className={td}>{r.entry_type}</td>
                        <td className={td}>{brl(r.expected_amount_cents)}</td>
                        <td className={td}>{brl(r.reported_amount_cents)}</td>
                        <td className={td}>{brl(r.difference_cents)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </section>

      <section className={card} aria-label="Métodos de pagamento">
        <h3 className="mb-1 font-semibold">Métodos de pagamento</h3>
        <p className="mb-3 text-sm text-muted-foreground">
          Provedor: <strong>desativado</strong> (sem seleção, sem credencial, ambiente{" "}
          {config?.environment ?? "sandbox"}). Presencial marcado fica ativo; online marcado é só
          preferência e continua bloqueado até a homologação/ativação de um provedor.
        </p>
        {configQuery.isLoading && (
          <Loading label="Carregando configuração..." className="justify-center py-6" />
        )}
        {configQuery.isError &&
          errorBox(
            "Configuração de pagamentos",
            configQuery.error,
            () => void configQuery.refetch(),
          )}
        {configQuery.isSuccess && (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <fieldset className="rounded-md border border-border p-3">
                <legend className="px-1 text-xs font-semibold">Presencial (ativo)</legend>
                <div className="space-y-2">
                  {PRESENCIAL_METHODS.map(([id, label]) => (
                    <label key={id} className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={enabledMethods.includes(id)}
                        onChange={() => toggleMethod(id)}
                      />
                      {label}
                    </label>
                  ))}
                </div>
              </fieldset>
              <fieldset className="rounded-md border border-border p-3">
                <legend className="px-1 text-xs font-semibold">
                  Online (bloqueado — só preferência)
                </legend>
                <div className="space-y-2">
                  {ONLINE_METHODS.map(([id, label]) => (
                    <label key={id} className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={enabledMethods.includes(id)}
                        onChange={() => toggleMethod(id)}
                      />
                      {label}
                      <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-semibold">
                        desativado
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
            </div>
            <div className="mt-4 grid gap-3 sm:grid-cols-2">
              <label className="text-xs font-medium">
                Nome da referência do segredo do provedor (secret_ref)
                <input
                  className={`${input} mt-1`}
                  maxLength={80}
                  placeholder="PAYMENT_PROVIDER_API_KEY"
                  value={secretRef}
                  onChange={(e) => setSecretRef(e.target.value)}
                />
                <span className="mt-0.5 block font-normal text-muted-foreground">
                  Só o NOME da variável no servidor, nunca o valor da chave. Sem provedor
                  selecionado, o servidor recusa cadastrar a referência.
                </span>
              </label>
              <label className="text-xs font-medium">
                Nome da referência do segredo do webhook (webhook_secret_ref)
                <input
                  className={`${input} mt-1`}
                  maxLength={80}
                  placeholder="PAYMENT_WEBHOOK_SECRET"
                  value={webhookSecretRef}
                  onChange={(e) => setWebhookSecretRef(e.target.value)}
                />
                <span className="mt-0.5 block font-normal text-muted-foreground">
                  Idem: só o nome. Cadastrar o nome não conecta provedor algum.
                </span>
              </label>
            </div>
            <button
              type="button"
              className={`${btn} mt-4`}
              disabled={saveConfig.isPending}
              onClick={() => saveConfig.mutate()}
            >
              {saveConfig.isPending ? "Salvando…" : "Salvar métodos"}
            </button>
            {config && !config.configured && (
              <p className="mt-2 text-xs text-muted-foreground">
                Nenhuma configuração gravada ainda: salvar cria o registro com provedor desativado.
              </p>
            )}
          </>
        )}
      </section>

      <section className={card} aria-label="Auditoria e permissões">
        <h3 className="mb-2 font-semibold">Auditoria e permissões</h3>
        <p className="mb-3 text-sm text-muted-foreground">
          Esta aba é só para administradores: o servidor valida sessão e papel (
          <code>has_role(admin)</code>) em cada função e o banco reforça via RLS — esconder a aba
          não é a proteção. Confirmação presencial, solicitação de reembolso, alteração de métodos e
          exportação de CSV ficam registrados em <code>payment_audit_log</code> com o admin
          responsável. Cliente nunca confirma pagamento nem solicita reembolso por esta tela.
        </p>
        {eventsQuery.isLoading && (
          <Loading label="Carregando auditoria..." className="justify-center py-6" />
        )}
        {eventsQuery.isError &&
          errorBox("Auditoria", eventsQuery.error, () => void eventsQuery.refetch())}
        {eventsQuery.isSuccess &&
          (eventsQuery.data.items.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Nenhum evento de pagamento registrado ainda.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-muted text-left">
                  <tr>
                    <th scope="col" className={th}>
                      Quando
                    </th>
                    <th scope="col" className={th}>
                      Evento
                    </th>
                    <th scope="col" className={th}>
                      Origem
                    </th>
                    <th scope="col" className={th}>
                      Transação
                    </th>
                    <th scope="col" className={th}>
                      Responsável
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {eventsQuery.data.items.map((e) => (
                    <tr key={e.id} className="border-t border-border">
                      <td className={td}>{when(e.created_at)}</td>
                      <td className={td}>{e.event_type}</td>
                      <td className={td}>{e.source}</td>
                      <td className={td} title={e.transaction_id ?? undefined}>
                        {shortId(e.transaction_id)}
                      </td>
                      <td className={td} title={e.actor_id ?? undefined}>
                        {shortId(e.actor_id)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
      </section>
    </div>
  );
}
