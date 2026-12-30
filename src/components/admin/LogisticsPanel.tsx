import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Loading } from "@/components/Loading";
import { formatBRL } from "@/data/products";
import {
  courierPerformance,
  groupQueueByZone,
  logisticsIndicators,
  slotOccupancy,
  ASSIGNMENT_STATUS_LABEL,
} from "@/lib/logistics-core";
import {
  adminConfirmDelivery,
  assignDelivery,
  deleteDeliveryClosure,
  deleteDeliverySlot,
  deleteDeliveryZone,
  generateProofCode,
  getLogisticsConfig,
  getLogisticsQueue,
  listCouriers,
  saveCourier,
  saveDeliveryClosure,
  saveDeliverySettings,
  saveDeliverySlot,
  saveDeliveryZone,
  unassignDelivery,
  type CourierRow,
  type LogisticsConfig,
  type LogisticsQueueOrder,
} from "@/lib/logistics.functions";
import { quoteDeliveryRule } from "@/lib/ops-operation-core";

/**
 * Painel de Logística (Fase 27) — aba do /admin.
 * Contrato em docs/FASE27-LOGISTICA.md; servidor em
 * `@/lib/logistics.functions` (admin no servidor + RLS/RPC).
 *
 * Sem a migration 0018: configuração de regiões/faixas/bloqueios e a
 * fila legada são reais (tabelas da 0002); entregadores/atribuição/
 * código de recebimento mostram a limitação, nada é simulado.
 * Sem provedor de mapas: sequência manual + link de navegação, sem
 * distância/tempo/GPS inventados.
 */

const input = "w-full rounded-md border border-input bg-background px-3 py-2 text-sm";
const btn =
  "rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50";
const btn2 =
  "inline-flex items-center gap-1 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50";
const card = "rounded-xl border border-border bg-card p-4";

type ServerCall = (args: { data: Record<string, unknown> }) => Promise<unknown>;
const errText = (e: unknown): string =>
  e instanceof Error ? e.message : typeof e === "string" ? e : "Erro inesperado.";
const WEEKDAYS = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"];

export function LogisticsPanel({ initialFocus: _initialFocus }: { initialFocus?: string } = {}) {
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [date, setDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [proofCode, setProofCode] = useState<{ orderNumber: string; code: string } | null>(null);

  const getConfig = useServerFn(getLogisticsConfig) as unknown as ServerCall;
  const getQueue = useServerFn(getLogisticsQueue) as unknown as ServerCall;
  const getCouriers = useServerFn(listCouriers) as unknown as ServerCall;

  const config = useQuery({
    queryKey: ["logistics", "config"],
    queryFn: () => getConfig({ data: {} }) as Promise<LogisticsConfig>,
  });
  const queue = useQuery({
    queryKey: ["logistics", "queue", date],
    queryFn: () =>
      getQueue({ data: { date } }) as Promise<{
        migration_applied: boolean;
        orders: LogisticsQueueOrder[];
        performance: { courierId: string; courierName: string | null; status: string }[];
      }>,
    refetchInterval: 15_000,
  });
  const couriers = useQuery({
    queryKey: ["logistics", "couriers"],
    queryFn: () =>
      getCouriers({ data: {} }) as Promise<{
        migration_applied: boolean;
        couriers: CourierRow[];
      }>,
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["logistics"] });
    void queryClient.invalidateQueries({ queryKey: ["ops-orders"] });
    void queryClient.invalidateQueries({ queryKey: ["ops-order"] });
  };
  const run = async (action: () => Promise<unknown>, okText: string) => {
    setNotice(null);
    try {
      await action();
      setNotice({ ok: true, text: okText });
      invalidate();
    } catch (e) {
      setNotice({ ok: false, text: errText(e) });
    }
  };

  const cfg = config.data;
  const orders = useMemo(() => queue.data?.orders ?? [], [queue.data]);
  const migrationApplied = queue.data?.migration_applied ?? cfg?.migration_applied ?? false;

  const indicators = useMemo(() => {
    const slotEnd = new Map((cfg?.slots ?? []).map((s) => [s.id, s.endHour]));
    return logisticsIndicators(
      orders
        .filter((o) => o.fulfillmentType === "delivery")
        .map((o) => ({
          operationalStatus: o.operationalStatus,
          deliveryDate: o.deliveryDate,
          slotEndHour: slotEnd.get(o.deliverySlot) ?? null,
          deliveredAt: o.deliveredAt,
          assignedCourierId: o.assignment?.courierId ?? null,
          failedAttempts: o.failedAttempts,
        })),
    );
  }, [orders, cfg]);
  const occupancy = useMemo(
    () =>
      slotOccupancy(
        orders.map((o) => ({
          deliveryDate: o.deliveryDate,
          deliverySlot: o.deliverySlot,
          status: o.legacyStatus,
        })),
        cfg?.slots ?? [],
        date,
      ),
    [orders, cfg, date],
  );
  const assignable = orders.filter(
    (o) =>
      o.fulfillmentType === "delivery" &&
      ["packed", "ready", "out_for_delivery"].includes(o.operationalStatus),
  );
  const grouped = useMemo(
    () =>
      groupQueueByZone(
        assignable.map((o) => ({ ...o, assignedCourierId: o.assignment?.courierId ?? null })),
        cfg?.zones ?? [],
      ),
    [assignable, cfg],
  );
  const performance = useMemo(
    () => courierPerformance(queue.data?.performance ?? []),
    [queue.data],
  );
  const courierName = new Map((couriers.data?.couriers ?? []).map((c) => [c.id, c.name]));

  if (config.isLoading || queue.isLoading)
    return <Loading label="Carregando logística..." className="justify-center py-16" />;
  if (config.error || queue.error)
    return (
      <p className="rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm">
        {errText(config.error ?? queue.error)}
      </p>
    );
  if (!cfg) return null;

  return (
    <div className="space-y-6">
      {!migrationApplied && (
        <p className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-sm">
          Entregadores, atribuição e código de recebimento requerem a migration da Fase 27, ainda
          não aplicada neste ambiente. Regiões, faixas, bloqueios e a fila abaixo são reais; nada
          aqui é simulado.
        </p>
      )}
      {notice && (
        <p
          className={`rounded-xl border p-3 text-sm ${
            notice.ok
              ? "border-emerald-500/40 bg-emerald-500/10"
              : "border-destructive/40 bg-destructive/10"
          }`}
          role="status"
        >
          {notice.text}
        </p>
      )}
      {proofCode && (
        <p className="rounded-xl border border-primary/40 bg-primary/10 p-4 text-sm">
          Código de recebimento do pedido <strong>{proofCode.orderNumber}</strong>:{" "}
          <strong className="text-lg tracking-widest">{proofCode.code}</strong> — mostrado uma única
          vez. Cliente com conta também recebe no centro de notificações; visitante, informe pelo
          canal de contato.
        </p>
      )}

      <section className={card}>
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <h2 className="text-lg font-bold">Indicadores do dia</h2>
          <input
            type="date"
            className="rounded-md border border-input bg-background px-2 py-1 text-sm"
            value={date}
            onChange={(e) => setDate(e.target.value)}
            aria-label="Data da fila"
          />
        </div>
        <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3 lg:grid-cols-6">
          {[
            ["Pendentes", indicators.pending],
            ["Em entrega", indicators.inProgress],
            ["Concluídas", indicators.completed],
            ["Atrasadas (janela vencida)", indicators.late],
            ["Tentativas frustradas", indicators.failedAttempts],
            ["Prontas sem entregador", indicators.unassignedReady],
          ].map(([label, value]) => (
            <div key={label} className="rounded-lg bg-muted p-3">
              <p className="text-2xl font-bold">{value}</p>
              <p className="text-muted-foreground">{label}</p>
            </div>
          ))}
        </div>
        <h3 className="mt-4 font-semibold">Ocupação por faixa ({date})</h3>
        <ul className="mt-2 space-y-1 text-sm">
          {occupancy.map((o) => (
            <li key={o.slotId} className="flex flex-wrap gap-2">
              <span className="font-medium">{o.slotId}</span>
              <span>
                {o.booked}/{o.capacity} pedidos
                {o.occupancyPercent != null ? ` (${o.occupancyPercent}%)` : ""}
                {o.full ? " — lotada" : ` — restam ${o.remaining}`}
              </span>
            </li>
          ))}
          {!occupancy.length && (
            <li className="text-muted-foreground">Nenhuma faixa cadastrada.</li>
          )}
        </ul>
        {performance.length > 0 && (
          <>
            <h3 className="mt-4 font-semibold">
              Desempenho por entregador (atribuições registradas)
            </h3>
            <ul className="mt-2 space-y-1 text-sm">
              {performance.map((p) => (
                <li key={p.courierId}>
                  {courierName.get(p.courierId) ?? p.courierId.slice(0, 8)}: {p.delivered}{" "}
                  entregues, {p.failed} frustradas, {p.inProgress} em andamento de {p.assigned}{" "}
                  atribuições
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      <QueueSection
        grouped={grouped}
        couriers={couriers.data?.couriers ?? []}
        migrationApplied={migrationApplied}
        run={run}
        onProofCode={setProofCode}
      />
      <CouriersSection
        couriers={couriers.data?.couriers ?? []}
        migrationApplied={migrationApplied}
        run={run}
      />
      <CepSimulatorSection cfg={cfg} />
      <SettingsSection cfg={cfg} run={run} />
      <SlotsSection cfg={cfg} run={run} />
      <ZonesSection cfg={cfg} run={run} />
      <ClosuresSection cfg={cfg} run={run} />
    </div>
  );
}

type Run = (action: () => Promise<unknown>, okText: string) => Promise<void>;

function QueueSection({
  grouped,
  couriers,
  migrationApplied,
  run,
  onProofCode,
}: {
  grouped: {
    zoneName: string;
    orders: (LogisticsQueueOrder & { assignedCourierId: string | null })[];
  }[];
  couriers: CourierRow[];
  migrationApplied: boolean;
  run: Run;
  onProofCode: (v: { orderNumber: string; code: string }) => void;
}) {
  const assign = useServerFn(assignDelivery) as unknown as ServerCall;
  const unassign = useServerFn(unassignDelivery) as unknown as ServerCall;
  const genCode = useServerFn(generateProofCode) as unknown as ServerCall;
  const confirmManual = useServerFn(adminConfirmDelivery) as unknown as ServerCall;
  const [selected, setSelected] = useState<Record<string, string>>({});
  const available = couriers.filter((c) => c.active && c.available);

  return (
    <section className={card}>
      <h2 className="mb-1 text-lg font-bold">Fila de entregas por região</h2>
      <p className="mb-3 text-sm text-muted-foreground">
        Distribuição manual, na ordem data/faixa/prioridade. Sem provedor de mapas não há rota
        otimizada, distância ou tempo estimado.
      </p>
      {!grouped.length && (
        <p className="text-sm text-muted-foreground">
          Nenhum pedido embalado/pronto/em entrega nesta data.
        </p>
      )}
      {grouped.map((group) => (
        <div key={group.zoneName} className="mb-4">
          <h3 className="font-semibold">{group.zoneName}</h3>
          <ul className="mt-2 space-y-2">
            {group.orders.map((o) => (
              <li key={o.id} className="rounded-lg border border-border p-3 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <strong>{o.orderNumber}</strong>
                  <span>{o.customerName}</span>
                  <span className="text-muted-foreground">
                    {o.deliverySlot} · {o.operationalStatus} · {formatBRL(o.total)}
                    {o.paymentMethod ? ` · ${o.paymentMethod}` : ""}
                  </span>
                  {o.failedAttempts > 0 && (
                    <span className="text-amber-600">
                      {o.failedAttempts} tentativa(s) frustrada(s)
                    </span>
                  )}
                </div>
                <p className="text-muted-foreground">
                  {o.deliveryAddress ?? "Sem endereço"}
                  {o.deliveryCep ? ` · CEP ${o.deliveryCep}` : ""}
                </p>
                {o.assignment ? (
                  <p className="mt-1">
                    Entregador: <strong>{o.assignment.courierName ?? "—"}</strong> (
                    {ASSIGNMENT_STATUS_LABEL[o.assignment.status] ?? o.assignment.status}
                    {o.assignment.routeSequence ? `, posição ${o.assignment.routeSequence}` : ""})
                  </p>
                ) : (
                  <p className="mt-1 text-amber-600">Sem entregador atribuído.</p>
                )}
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <select
                    className="rounded-md border border-input bg-background px-2 py-1.5 text-sm"
                    value={selected[o.id] ?? o.assignment?.courierId ?? ""}
                    onChange={(e) => setSelected({ ...selected, [o.id]: e.target.value })}
                    disabled={!migrationApplied}
                    aria-label={`Entregador do pedido ${o.orderNumber}`}
                  >
                    <option value="">Escolher entregador…</option>
                    {available.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                        {c.userId ? "" : " (sem login vinculado)"}
                      </option>
                    ))}
                  </select>
                  <button
                    className={btn2}
                    disabled={!migrationApplied || !(selected[o.id] ?? o.assignment?.courierId)}
                    onClick={() =>
                      void run(
                        () =>
                          assign({
                            data: {
                              orderId: o.id,
                              courierId: selected[o.id] ?? o.assignment?.courierId,
                              routeSequence: null,
                              reason: o.assignment ? "Reatribuição pelo painel" : null,
                            },
                          }),
                        `Pedido ${o.orderNumber} atribuído.`,
                      )
                    }
                  >
                    {o.assignment ? "Reatribuir" : "Atribuir"}
                  </button>
                  {o.assignment?.status === "assigned" && (
                    <button
                      className={btn2}
                      onClick={() => {
                        const reason = window.prompt("Motivo da desatribuição:");
                        if (!reason) return;
                        void run(
                          () => unassign({ data: { assignmentId: o.assignment!.id, reason } }),
                          "Entrega desatribuída.",
                        );
                      }}
                    >
                      Desatribuir
                    </button>
                  )}
                  <button
                    className={btn2}
                    disabled={!migrationApplied}
                    onClick={() =>
                      void run(async () => {
                        const res = (await genCode({ data: { orderId: o.id } })) as {
                          code: string;
                        };
                        onProofCode({ orderNumber: o.orderNumber, code: res.code });
                      }, "Código de recebimento gerado.")
                    }
                  >
                    Gerar código de recebimento
                  </button>
                  {o.assignment?.status === "out_for_delivery" && (
                    <button
                      className={btn2}
                      onClick={() => {
                        const reason = window.prompt(
                          "Confirmação manual sem código — motivo obrigatório:",
                        );
                        if (!reason) return;
                        void run(
                          () =>
                            confirmManual({
                              data: {
                                assignmentId: o.assignment!.id,
                                receiverName: null,
                                reason,
                                idempotencyKey: `manual-${o.assignment!.id}`,
                              },
                            }),
                          "Entrega confirmada manualmente (motivo registrado).",
                        );
                      }}
                    >
                      Confirmar manual
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}

function CouriersSection({
  couriers,
  migrationApplied,
  run,
}: {
  couriers: CourierRow[];
  migrationApplied: boolean;
  run: Run;
}) {
  const save = useServerFn(saveCourier) as unknown as ServerCall;
  const [form, setForm] = useState({
    id: "",
    name: "",
    phone: "",
    userId: "",
    vehicle: "",
    active: true,
    available: true,
    notes: "",
  });
  const submit = () =>
    void run(
      () =>
        save({
          data: {
            ...(form.id ? { id: form.id } : {}),
            name: form.name,
            phone: form.phone || null,
            userId: form.userId || null,
            vehicle: form.vehicle || null,
            active: form.active,
            available: form.available,
            notes: form.notes || null,
          },
        }),
      "Entregador salvo.",
    );
  return (
    <section className={card}>
      <h2 className="mb-1 text-lg font-bold">Entregadores</h2>
      <p className="mb-3 text-sm text-muted-foreground">
        O entregador cria a conta em /conta e o admin vincula o ID do usuário aqui. Sem vínculo ele
        é só cadastro nominal, sem acesso à área /entregador. Desativar revoga o acesso.
      </p>
      <ul className="mb-4 space-y-2 text-sm">
        {couriers.map((c) => (
          <li
            key={c.id}
            className="flex flex-wrap items-center gap-2 rounded-lg border border-border p-3"
          >
            <strong>{c.name}</strong>
            <span className="text-muted-foreground">
              {c.active ? (c.available ? "ativo e disponível" : "ativo, indisponível") : "inativo"}
              {c.vehicle ? ` · ${c.vehicle}` : ""}
              {c.userId ? " · login vinculado" : " · sem login"}
            </span>
            <button
              className={btn2}
              onClick={() =>
                setForm({
                  id: c.id,
                  name: c.name,
                  phone: c.phone ?? "",
                  userId: c.userId ?? "",
                  vehicle: c.vehicle ?? "",
                  active: c.active,
                  available: c.available,
                  notes: c.notes ?? "",
                })
              }
            >
              Editar
            </button>
          </li>
        ))}
        {!couriers.length && (
          <li className="text-muted-foreground">Nenhum entregador cadastrado.</li>
        )}
      </ul>
      <div className="grid gap-2 sm:grid-cols-2">
        <input
          className={input}
          placeholder="Nome"
          value={form.name}
          onChange={(e) => setForm({ ...form, name: e.target.value })}
        />
        <input
          className={input}
          placeholder="Telefone"
          value={form.phone}
          onChange={(e) => setForm({ ...form, phone: e.target.value })}
        />
        <input
          className={input}
          placeholder="ID do usuário (login em /conta)"
          value={form.userId}
          onChange={(e) => setForm({ ...form, userId: e.target.value })}
        />
        <input
          className={input}
          placeholder="Veículo"
          value={form.vehicle}
          onChange={(e) => setForm({ ...form, vehicle: e.target.value })}
        />
        <input
          className={input}
          placeholder="Observações internas"
          value={form.notes}
          onChange={(e) => setForm({ ...form, notes: e.target.value })}
        />
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={form.active}
            onChange={(e) => setForm({ ...form, active: e.target.checked })}
          />{" "}
          Ativo
          <input
            type="checkbox"
            checked={form.available}
            onChange={(e) => setForm({ ...form, available: e.target.checked })}
          />{" "}
          Disponível
        </label>
      </div>
      <button
        className={`${btn} mt-3`}
        disabled={!migrationApplied || form.name.trim().length < 2}
        onClick={submit}
      >
        {form.id ? "Salvar entregador" : "Cadastrar entregador"}
      </button>
    </section>
  );
}

/**
 * Etapa 10 — simulador de CEP do admin. Usa a configuração real já
 * carregada (settings/zones/slots/closures do banco) e a MESMA regra
 * pura do quote do checkout (quoteDeliveryRule): zona, taxa própria
 * ou padrão, frete grátis, pedido mínimo e próximas janelas. A
 * lotação da faixa só o pedido confirma (capacidade sob trava).
 */
function CepSimulatorSection({ cfg }: { cfg: LogisticsConfig }) {
  const [cep, setCep] = useState("");
  const [subtotal, setSubtotal] = useState("");
  const subtotalCents = Math.round(
    (Number(subtotal.replace(/\./g, "").replace(",", ".")) || 0) * 100,
  );
  const quote =
    cep.replace(/\D/g, "").length >= 8
      ? quoteDeliveryRule({
          cep,
          subtotalCents,
          settings: {
            minOrderCents: Math.round(cfg.settings.minOrder * 100),
            feeCents: Math.round(cfg.settings.fee * 100),
            freeThresholdCents:
              cfg.settings.freeThreshold == null
                ? null
                : Math.round(cfg.settings.freeThreshold * 100),
            deliveryEnabled: cfg.settings.deliveryEnabled,
            pickupEnabled: cfg.settings.pickupEnabled,
            minLeadMinutes: cfg.settings.minLeadMinutes,
            maxDaysAhead: cfg.settings.maxDaysAhead,
          },
          zones: cfg.zones.map((z) => ({
            name: z.name,
            cepStart: z.cepStart,
            cepEnd: z.cepEnd,
            feeOverrideCents: z.feeOverride == null ? null : Math.round(z.feeOverride * 100),
            active: z.active,
          })),
          slots: cfg.slots,
          closures: cfg.closures,
        })
      : null;
  return (
    <section className={card} aria-label="Simulador de CEP">
      <h2 className="mb-1 text-lg font-bold">Simulador de CEP (cotação do checkout)</h2>
      <p className="mb-3 text-sm text-muted-foreground">
        Mesma regra que o cliente vê na revisão: região ativa, taxa da região ou padrão, frete
        grátis, pedido mínimo e janelas. Não cria pedido nem reserva faixa.
      </p>
      <div className="flex flex-wrap gap-2">
        <label className="text-sm">
          CEP
          <input
            className={`${input} block w-40`}
            inputMode="numeric"
            placeholder="00000-000"
            value={cep}
            onChange={(e) => setCep(e.target.value)}
            aria-label="CEP para simular"
          />
        </label>
        <label className="text-sm">
          Subtotal de mercadoria (R$)
          <input
            className={`${input} block w-44`}
            inputMode="decimal"
            placeholder="Ex.: 80,00"
            value={subtotal}
            onChange={(e) => setSubtotal(e.target.value)}
            aria-label="Subtotal para simular"
          />
        </label>
      </div>
      {quote && (
        <div className="mt-3 space-y-1 text-sm" role="status">
          {!quote.validCep ? (
            <p className="text-destructive">CEP inválido (8 números, não repetidos).</p>
          ) : !quote.deliveryEnabled ? (
            <p className="text-destructive">
              Entrega desativada na configuração — o checkout recusa entrega neste CEP.
            </p>
          ) : !quote.served ? (
            <p className="text-destructive">
              Fora da área: nenhuma região ativa cobre este CEP. O checkout recusa a entrega
              {quote.pickupEnabled ? "; retirada continua possível" : ""}.
            </p>
          ) : (
            <>
              <p>
                <strong>{quote.zoneName ?? "Região atendida"}</strong> (CEP {quote.zoneRange}) ·
                taxa{" "}
                {quote.freeShipping ? (
                  <>
                    grátis neste subtotal (taxa seria {formatBRL((quote.baseFeeCents ?? 0) / 100)})
                  </>
                ) : (
                  <>
                    {formatBRL((quote.feeCents ?? 0) / 100)} (
                    {quote.feeSource === "zone" ? "taxa própria da região" : "taxa padrão"})
                  </>
                )}
              </p>
              <p>
                Pedido mínimo {formatBRL((quote.minOrderCents ?? 0) / 100)}
                {quote.belowMinimum ? (
                  <>
                    {" "}
                    —{" "}
                    <span className="font-semibold text-destructive">
                      faltam {formatBRL(quote.missingForMinimumCents / 100)}
                    </span>
                  </>
                ) : (
                  " — atingido neste subtotal"
                )}
                {quote.freeThresholdCents != null && !quote.freeShipping && (
                  <>
                    {" "}
                    · frete grátis a partir de {formatBRL(
                      quote.freeThresholdCents / 100,
                    )} (faltam {formatBRL((quote.missingForFreeCents ?? 0) / 100)})
                  </>
                )}
              </p>
              <p>
                Próximas janelas:{" "}
                {quote.nextWindows.length
                  ? quote.nextWindows
                      .map((w) => `${w.day.split("-").reverse().join("/")} ${w.label}`)
                      .join(" · ")
                  : "nenhuma janela aberta na regra (dias/faixas/bloqueios)"}
                <span className="text-muted-foreground">
                  {" "}
                  — lotação da faixa é confirmada no pedido.
                </span>
              </p>
            </>
          )}
        </div>
      )}
    </section>
  );
}

function SettingsSection({ cfg, run }: { cfg: LogisticsConfig; run: Run }) {
  const save = useServerFn(saveDeliverySettings) as unknown as ServerCall;
  const [form, setForm] = useState(() => ({
    minOrder: String(cfg.settings.minOrder),
    fee: String(cfg.settings.fee),
    freeThreshold: cfg.settings.freeThreshold == null ? "" : String(cfg.settings.freeThreshold),
    minLeadMinutes: String(cfg.settings.minLeadMinutes),
    maxDaysAhead: String(cfg.settings.maxDaysAhead),
    deliveryEnabled: cfg.settings.deliveryEnabled,
    pickupEnabled: cfg.settings.pickupEnabled,
    pickupAddress: cfg.settings.pickupAddress ?? "",
    pickupInstructions: cfg.settings.pickupInstructions ?? "",
  }));
  return (
    <section className={card}>
      <h2 className="mb-3 text-lg font-bold">Configuração de entrega e retirada</h2>
      <div className="grid gap-2 sm:grid-cols-3">
        {(
          [
            ["minOrder", "Pedido mínimo (R$)"],
            ["fee", "Taxa de entrega (R$)"],
            ["freeThreshold", "Frete grátis a partir de (R$, vazio = sem)"],
            ["minLeadMinutes", "Antecedência mínima (min)"],
            ["maxDaysAhead", "Dias à frente para agendar"],
          ] as const
        ).map(([key, label]) => (
          <label key={key} className="text-sm">
            {label}
            <input
              className={input}
              inputMode="decimal"
              value={form[key]}
              onChange={(e) => setForm({ ...form, [key]: e.target.value })}
            />
          </label>
        ))}
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={form.deliveryEnabled}
            disabled={!cfg.migration_applied}
            onChange={(e) => setForm({ ...form, deliveryEnabled: e.target.checked })}
          />
          Entrega ativa
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={form.pickupEnabled}
            disabled={!cfg.migration_applied}
            onChange={(e) => setForm({ ...form, pickupEnabled: e.target.checked })}
          />
          Retirada ativa
        </label>
        <input
          className={input}
          placeholder="Endereço de retirada"
          disabled={!cfg.migration_applied}
          value={form.pickupAddress}
          onChange={(e) => setForm({ ...form, pickupAddress: e.target.value })}
        />
        <input
          className={input}
          placeholder="Instruções de retirada"
          disabled={!cfg.migration_applied}
          value={form.pickupInstructions}
          onChange={(e) => setForm({ ...form, pickupInstructions: e.target.value })}
        />
      </div>
      <button
        className={`${btn} mt-3`}
        onClick={() =>
          void run(
            () =>
              save({
                data: {
                  minOrder: Number(form.minOrder.replace(",", ".")),
                  fee: Number(form.fee.replace(",", ".")),
                  freeThreshold: form.freeThreshold.trim()
                    ? Number(form.freeThreshold.replace(",", "."))
                    : null,
                  minLeadMinutes: Number(form.minLeadMinutes),
                  maxDaysAhead: Number(form.maxDaysAhead),
                  deliveryEnabled: form.deliveryEnabled,
                  pickupEnabled: form.pickupEnabled,
                  pickupAddress: form.pickupAddress || null,
                  pickupInstructions: form.pickupInstructions || null,
                },
              }),
            "Configuração salva.",
          )
        }
      >
        Salvar configuração
      </button>
    </section>
  );
}

function SlotsSection({ cfg, run }: { cfg: LogisticsConfig; run: Run }) {
  const save = useServerFn(saveDeliverySlot) as unknown as ServerCall;
  const remove = useServerFn(deleteDeliverySlot) as unknown as ServerCall;
  const [form, setForm] = useState({
    id: "",
    label: "",
    startHour: "8",
    endHour: "10",
    capacity: "8",
    weekdays: [1, 2, 3, 4, 5, 6] as number[],
    active: true,
  });
  return (
    <section className={card}>
      <h2 className="mb-3 text-lg font-bold">Faixas de horário e capacidade</h2>
      <ul className="mb-4 space-y-2 text-sm">
        {cfg.slots.map((s) => (
          <li
            key={s.id}
            className="flex flex-wrap items-center gap-2 rounded-lg border border-border p-3"
          >
            <strong>{s.label}</strong>
            <span className="text-muted-foreground">
              {s.id} · {s.startHour}h–{s.endHour}h · capacidade {s.capacity} ·{" "}
              {s.weekdays.map((d) => WEEKDAYS[d]).join(", ")} · {s.active ? "ativa" : "inativa"}
            </span>
            <button
              className={btn2}
              onClick={() =>
                setForm({
                  id: s.id,
                  label: s.label,
                  startHour: String(s.startHour),
                  endHour: String(s.endHour),
                  capacity: String(s.capacity),
                  weekdays: s.weekdays,
                  active: s.active,
                })
              }
            >
              Editar
            </button>
            <button
              className={btn2}
              onClick={() => {
                if (
                  !window.confirm(
                    `Apagar a faixa ${s.label}? Faixa com pedidos deve ser desativada.`,
                  )
                )
                  return;
                void run(() => remove({ data: { id: s.id } }), "Faixa apagada.");
              }}
            >
              Apagar
            </button>
          </li>
        ))}
      </ul>
      <div className="grid gap-2 sm:grid-cols-3">
        <input
          className={input}
          placeholder="Código (ex.: 08-10)"
          value={form.id}
          onChange={(e) => setForm({ ...form, id: e.target.value })}
        />
        <input
          className={input}
          placeholder="Rótulo (ex.: 08h às 10h)"
          value={form.label}
          onChange={(e) => setForm({ ...form, label: e.target.value })}
        />
        <input
          className={input}
          placeholder="Capacidade"
          inputMode="numeric"
          value={form.capacity}
          onChange={(e) => setForm({ ...form, capacity: e.target.value })}
        />
        <input
          className={input}
          placeholder="Hora inicial"
          inputMode="numeric"
          value={form.startHour}
          onChange={(e) => setForm({ ...form, startHour: e.target.value })}
        />
        <input
          className={input}
          placeholder="Hora final"
          inputMode="numeric"
          value={form.endHour}
          onChange={(e) => setForm({ ...form, endHour: e.target.value })}
        />
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={form.active}
            onChange={(e) => setForm({ ...form, active: e.target.checked })}
          />{" "}
          Ativa
        </label>
      </div>
      <div className="mt-2 flex flex-wrap gap-2 text-sm">
        {WEEKDAYS.map((label, day) => (
          <label key={day} className="flex items-center gap-1">
            <input
              type="checkbox"
              checked={form.weekdays.includes(day)}
              onChange={(e) =>
                setForm({
                  ...form,
                  weekdays: e.target.checked
                    ? [...form.weekdays, day].sort()
                    : form.weekdays.filter((d) => d !== day),
                })
              }
            />
            {label}
          </label>
        ))}
      </div>
      <button
        className={`${btn} mt-3`}
        onClick={() =>
          void run(
            () =>
              save({
                data: {
                  id: form.id,
                  label: form.label,
                  startHour: Number(form.startHour),
                  endHour: Number(form.endHour),
                  capacity: Number(form.capacity),
                  weekdays: form.weekdays,
                  active: form.active,
                },
              }),
            "Faixa salva.",
          )
        }
      >
        Salvar faixa
      </button>
    </section>
  );
}

function ZonesSection({ cfg, run }: { cfg: LogisticsConfig; run: Run }) {
  const save = useServerFn(saveDeliveryZone) as unknown as ServerCall;
  const remove = useServerFn(deleteDeliveryZone) as unknown as ServerCall;
  const [form, setForm] = useState({
    id: "",
    name: "",
    cepStart: "",
    cepEnd: "",
    feeOverride: "",
    active: true,
  });
  return (
    <section className={card}>
      <h2 className="mb-1 text-lg font-bold">Regiões atendidas (CEP)</h2>
      <p className="mb-3 text-sm text-muted-foreground">
        Só região ativa cadastrada aqui é cobertura real. Revise intervalos amplos herdados e
        desative o que a loja não atende. Regiões ativas não podem se sobrepor.
      </p>
      <ul className="mb-4 space-y-2 text-sm">
        {cfg.zones.map((z) => (
          <li
            key={z.id}
            className="flex flex-wrap items-center gap-2 rounded-lg border border-border p-3"
          >
            <strong>{z.name}</strong>
            <span className="text-muted-foreground">
              CEP {z.cepStart}–{z.cepEnd}
              {z.feeOverride != null
                ? ` · taxa ${formatBRL(z.feeOverride)}`
                : " · taxa padrão"} · {z.active ? "ativa" : "inativa"}
            </span>
            <button
              className={btn2}
              onClick={() =>
                setForm({
                  id: z.id,
                  name: z.name,
                  cepStart: z.cepStart,
                  cepEnd: z.cepEnd,
                  feeOverride: z.feeOverride == null ? "" : String(z.feeOverride),
                  active: z.active,
                })
              }
            >
              Editar
            </button>
            <button
              className={btn2}
              onClick={() => {
                if (!window.confirm(`Apagar a região ${z.name}?`)) return;
                void run(() => remove({ data: { id: z.id } }), "Região apagada.");
              }}
            >
              Apagar
            </button>
          </li>
        ))}
        {!cfg.zones.length && (
          <li className="text-amber-600">Nenhuma região cadastrada: nenhum CEP é atendido.</li>
        )}
      </ul>
      <div className="grid gap-2 sm:grid-cols-3">
        <input
          className={input}
          placeholder="Nome da região"
          value={form.name}
          onChange={(e) => setForm({ ...form, name: e.target.value })}
        />
        <input
          className={input}
          placeholder="CEP inicial"
          value={form.cepStart}
          onChange={(e) => setForm({ ...form, cepStart: e.target.value })}
        />
        <input
          className={input}
          placeholder="CEP final"
          value={form.cepEnd}
          onChange={(e) => setForm({ ...form, cepEnd: e.target.value })}
        />
        <input
          className={input}
          placeholder="Taxa própria (vazio = padrão)"
          value={form.feeOverride}
          onChange={(e) => setForm({ ...form, feeOverride: e.target.value })}
        />
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={form.active}
            onChange={(e) => setForm({ ...form, active: e.target.checked })}
          />{" "}
          Ativa
        </label>
      </div>
      <button
        className={`${btn} mt-3`}
        onClick={() =>
          void run(
            () =>
              save({
                data: {
                  ...(form.id ? { id: form.id } : {}),
                  name: form.name,
                  cepStart: form.cepStart,
                  cepEnd: form.cepEnd,
                  feeOverride: form.feeOverride.trim()
                    ? Number(form.feeOverride.replace(",", "."))
                    : null,
                  active: form.active,
                },
              }),
            "Região salva.",
          )
        }
      >
        Salvar região
      </button>
    </section>
  );
}

function ClosuresSection({ cfg, run }: { cfg: LogisticsConfig; run: Run }) {
  const save = useServerFn(saveDeliveryClosure) as unknown as ServerCall;
  const remove = useServerFn(deleteDeliveryClosure) as unknown as ServerCall;
  const [form, setForm] = useState({ day: "", reason: "" });
  return (
    <section className={card}>
      <h2 className="mb-3 text-lg font-bold">Feriados e bloqueios</h2>
      <ul className="mb-4 space-y-2 text-sm">
        {cfg.closures.map((c) => (
          <li
            key={c.day}
            className="flex flex-wrap items-center gap-2 rounded-lg border border-border p-3"
          >
            <strong>{c.day}</strong>
            <span className="text-muted-foreground">{c.reason}</span>
            <button
              className={btn2}
              onClick={() => void run(() => remove({ data: { day: c.day } }), "Bloqueio removido.")}
            >
              Remover
            </button>
          </li>
        ))}
        {!cfg.closures.length && (
          <li className="text-muted-foreground">Nenhum bloqueio cadastrado.</li>
        )}
      </ul>
      <div className="flex flex-wrap gap-2">
        <input
          type="date"
          className="rounded-md border border-input bg-background px-3 py-2 text-sm"
          value={form.day}
          onChange={(e) => setForm({ ...form, day: e.target.value })}
        />
        <input
          className={`${input} max-w-sm`}
          placeholder="Motivo (feriado, inventário…)"
          value={form.reason}
          onChange={(e) => setForm({ ...form, reason: e.target.value })}
        />
        <button
          className={btn}
          disabled={!form.day || !form.reason.trim()}
          onClick={() => void run(() => save({ data: form }), "Bloqueio salvo.")}
        >
          Bloquear data
        </button>
      </div>
    </section>
  );
}
