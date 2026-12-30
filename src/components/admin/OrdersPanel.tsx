import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Loading } from "@/components/Loading";
import { formatBRL } from "@/data/products";
import { supabase } from "@/integrations/supabase/client";
import { OPS_LABEL } from "@/lib/order-ops-core";
import {
  assignOrder,
  decideSubstitution,
  getOpsOrder,
  listAssignees,
  listOpsOrders,
  requestSubstitution,
  saveInternalNote,
  transitionOpsOrder,
  updatePicking,
  type OpsAssignee,
  type OpsOrderDetail,
  type OpsOrderListItem,
  type OpsOrdersResult,
} from "@/lib/order-ops.functions";
import {
  FULFILLMENT_LABEL,
  FULFILLMENT_TYPES,
  OPS_PAYMENT_METHODS,
  OPS_PAYMENT_METHOD_LABEL,
  OPS_PAYMENT_STATUSES,
  OPS_PAYMENT_STATUS_LABEL,
  OPS_PRIORITIES,
  OPS_PRIORITY_LABEL,
  PICKING_STATUS_LABEL,
} from "@/lib/order-ops-schemas";

/**
 * Painel de Operação de Pedidos (Fase 25) — aba do /admin.
 * Servidor em `@/lib/order-ops.functions` (admin-only, RLS). Sem dados
 * fictícios: sem a migration da Fase 25 a lista mostra o legado mapeado
 * (banner explícito) e separação/substituição/atribuição falham com a
 * mensagem real do servidor.
 *
 * Atualização: polling de 15s sempre; canal realtime do Supabase
 * (postgres_changes em orders) como aceleração quando a publicação
 * realtime estiver habilitada — se não estiver, o polling cobre.
 * Alerta de pedido novo: visual sempre; som (WebAudio) só se o usuário
 * ligar o toggle (preferência em localStorage, gesto do usuário).
 */

const input = "rounded-md border border-input bg-background px-3 py-2 text-sm";
const btn =
  "rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50";
const btn2 =
  "inline-flex items-center gap-1 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50";
const card = "rounded-xl border border-border bg-card p-4";
const th = "p-2 text-left font-semibold";
const td = "p-2 align-top";

type ServerCall = (args: { data: Record<string, unknown> }) => Promise<unknown>;

const errText = (e: unknown): string =>
  e instanceof Error ? e.message : typeof e === "string" ? e : "Erro inesperado.";
const when = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString("pt-BR") : "—";
const opsLabel = (status: string) => (OPS_LABEL as Record<string, string>)[status] ?? status;
const priorityLabel = (p: string) => (OPS_PRIORITY_LABEL as Record<string, string>)[p] ?? p;
const methodLabel = (m: string | null) =>
  m ? ((OPS_PAYMENT_METHOD_LABEL as Record<string, string>)[m] ?? m) : "—";
const paymentStatusLabel = (s: string | null) =>
  s ? ((OPS_PAYMENT_STATUS_LABEL as Record<string, string>)[s] ?? s) : "—";

/**
 * Transições oferecidas na UI (o servidor/RPC decide de verdade).
 * Estado desconhecido (core divergiu): oferece os demais estados de
 * OPS_LABEL e deixa o servidor recusar o que não for válido.
 */
const NEXT_OPS: Record<string, string[]> = {
  received: ["awaiting_payment", "confirmed", "cancelled"],
  pending_confirmation: ["awaiting_payment", "confirmed", "cancelled"],
  awaiting_payment: ["confirmed", "cancelled"],
  confirmed: ["picking", "cancelled"],
  picking: ["awaiting_substitution", "checked", "cancelled"],
  preparing: ["awaiting_substitution", "checked", "cancelled"],
  awaiting_substitution: ["picking", "cancelled"],
  substitution_pending: ["picking", "cancelled"],
  checked: ["packed", "picking", "cancelled"],
  packed: ["ready", "cancelled"],
  ready: ["out_for_delivery", "delivered", "cancelled"],
  ready_for_delivery: ["out_for_delivery", "cancelled"],
  ready_for_pickup: ["delivered", "cancelled"],
  out_for_delivery: ["delivered"],
  delivered: [],
  cancelled: [],
};
function nextOpsStatuses(current: string, fulfillment?: string | null): string[] {
  const known = NEXT_OPS[current];
  const all = Object.keys(OPS_LABEL as Record<string, string>);
  const candidates = known ?? all.filter((s) => s !== current);
  return candidates.filter(
    (s) =>
      all.includes(s) &&
      s !== current &&
      // ready: retirada entrega no balcão; entrega sai p/ rua (guarda do core).
      !(current === "ready" && fulfillment === "pickup" && s === "out_for_delivery") &&
      !(current === "ready" && fulfillment === "delivery" && s === "delivered"),
  );
}

interface Filters {
  status: string;
  search: string;
  from: string;
  to: string;
  payment_method: string;
  payment_status: string;
  fulfillment_type: string;
  assignee_id: string;
  priority: string;
}
const EMPTY_FILTERS: Filters = {
  status: "",
  search: "",
  from: "",
  to: "",
  payment_method: "",
  payment_status: "",
  fulfillment_type: "",
  assignee_id: "",
  priority: "",
};

const SOUND_KEY = "orders-panel-sound";
const VIEW_KEY = "orders-panel-view";

function beep() {
  try {
    const Ctx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 880;
    gain.gain.value = 0.08;
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.35);
    osc.onended = () => void ctx.close();
  } catch {
    /* som é opcional; nunca quebra o painel */
  }
}

interface BarcodeDetectorLike {
  detect(source: CanvasImageSource): Promise<{ rawValue?: string }[]>;
}
type BarcodeDetectorCtor = new (options?: { formats?: string[] }) => BarcodeDetectorLike;

export interface OrdersPanelProps {
  /** Pedido aberto de início (deep-link da integração no /admin). */
  initialOrderId?: string;
}

export function OrdersPanel({ initialOrderId }: OrdersPanelProps = {}) {
  const qc = useQueryClient();
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  const [view, setView] = useState<"table" | "kanban">(() =>
    typeof localStorage !== "undefined" && localStorage.getItem(VIEW_KEY) === "kanban"
      ? "kanban"
      : "table",
  );
  const [soundOn, setSoundOn] = useState<boolean>(
    () => typeof localStorage !== "undefined" && localStorage.getItem(SOUND_KEY) === "1",
  );
  const [selectedId, setSelectedId] = useState<string | null>(initialOrderId ?? null);
  const [newOrderIds, setNewOrderIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [printMode, setPrintMode] = useState<"picking" | "receipt">("picking");
  const [customerDecided, setCustomerDecided] = useState<Record<string, boolean>>({});
  const [financialApproved, setFinancialApproved] = useState<Record<string, boolean>>({});

  const callList = useServerFn(listOpsOrders) as unknown as ServerCall;
  const callDetail = useServerFn(getOpsOrder) as unknown as ServerCall;
  const callAssignees = useServerFn(listAssignees) as unknown as ServerCall;
  const callTransition = useServerFn(transitionOpsOrder) as unknown as ServerCall;
  const callPicking = useServerFn(updatePicking) as unknown as ServerCall;
  const callRequestSub = useServerFn(requestSubstitution) as unknown as ServerCall;
  const callDecideSub = useServerFn(decideSubstitution) as unknown as ServerCall;
  const callAssign = useServerFn(assignOrder) as unknown as ServerCall;
  const callNote = useServerFn(saveInternalNote) as unknown as ServerCall;

  const filterData = useMemo(() => {
    const data: Record<string, unknown> = { limit: 200, offset: 0 };
    for (const [key, value] of Object.entries(filters)) if (value.trim()) data[key] = value.trim();
    return data;
  }, [filters]);

  const listQuery = useQuery({
    queryKey: ["ops-orders", filterData],
    queryFn: async () => (await callList({ data: filterData })) as OpsOrdersResult,
    refetchInterval: 15_000,
  });
  const assigneesQuery = useQuery({
    queryKey: ["ops-assignees"],
    queryFn: async () => ((await callAssignees({ data: {} })) as { items: OpsAssignee[] }).items,
    staleTime: 60_000,
  });
  const detailQuery = useQuery({
    queryKey: ["ops-order", selectedId],
    queryFn: async () => (await callDetail({ data: { id: selectedId } })) as OpsOrderDetail,
    enabled: !!selectedId,
    refetchInterval: 15_000,
  });

  // Realtime como aceleração; polling de 15s é a garantia.
  useEffect(() => {
    let channel: { unsubscribe?: () => void } | null = null;
    try {
      const client = supabase as unknown as {
        channel: (name: string) => {
          on: (
            type: string,
            filter: Record<string, unknown>,
            cb: () => void,
          ) => { subscribe: () => { unsubscribe?: () => void } };
        };
        removeChannel?: (ch: unknown) => void;
      };
      channel = client
        .channel("ops-orders-panel")
        .on("postgres_changes", { event: "*", schema: "public", table: "orders" }, () => {
          void qc.invalidateQueries({ queryKey: ["ops-orders"] });
          void qc.invalidateQueries({ queryKey: ["ops-order"] });
        })
        .subscribe();
      return () => {
        try {
          if (client.removeChannel && channel) client.removeChannel(channel);
          else channel?.unsubscribe?.();
        } catch {
          /* limpeza best-effort */
        }
      };
    } catch {
      return undefined;
    }
  }, [qc]);

  // Alerta de pedido novo (visual sempre; som só com toggle ligado).
  const knownIds = useRef<Set<string> | null>(null);
  const soundRef = useRef(soundOn);
  soundRef.current = soundOn;
  useEffect(() => {
    const items = listQuery.data?.items;
    if (!items) return;
    const ids = new Set(items.map((i) => i.id));
    if (knownIds.current === null) {
      knownIds.current = ids;
      return;
    }
    const fresh = items.filter((i) => !knownIds.current?.has(i.id));
    knownIds.current = ids;
    if (fresh.length) {
      setNewOrderIds(fresh.map((i) => i.order_number));
      if (soundRef.current) beep();
    }
  }, [listQuery.data]);

  const invalidate = async () => {
    await qc.invalidateQueries({ queryKey: ["ops-orders"] });
    await qc.invalidateQueries({ queryKey: ["ops-order"] });
  };

  async function run(action: () => Promise<unknown>, okText: string) {
    setBusy(true);
    try {
      await action();
      setNotice({ kind: "ok", text: okText });
      await invalidate();
    } catch (e) {
      setNotice({ kind: "err", text: errText(e) });
    } finally {
      setBusy(false);
    }
  }

  const detail = detailQuery.data;
  const isConflict = notice?.kind === "err" && /conflito de versão/i.test(notice.text);

  // ---- estado local do detalhe ----
  const [picked, setPicked] = useState<
    Record<string, { qty: string; grams: string; notes: string }>
  >({});
  const [subChoice, setSubChoice] = useState<Record<string, string>>({});
  const [subReason, setSubReason] = useState<Record<string, string>>({});
  const [expandedSub, setExpandedSub] = useState<string | null>(null);
  const [noteText, setNoteText] = useState("");
  const [transitionReason, setTransitionReason] = useState("");
  const [barcode, setBarcode] = useState("");
  const [highlightItem, setHighlightItem] = useState<string | null>(null);
  const detailIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!detail || detailIdRef.current === detail.order.id) return;
    detailIdRef.current = detail.order.id;
    setNoteText(detail.internal_note);
    setTransitionReason("");
    setExpandedSub(null);
    setHighlightItem(null);
    setPicked(
      Object.fromEntries(
        detail.items.map((item) => [
          item.id,
          {
            qty: String(
              item.sale_mode === "weight"
                ? item.quantity
                : (item.picking?.picked_quantity ?? item.quantity),
            ),
            grams: String(
              item.picking?.picked_grams ?? item.actual_grams ?? item.estimated_grams ?? "",
            ),
            notes: item.picking?.notes ?? "",
          },
        ]),
      ),
    );
  }, [detail]);

  const groupedItems = useMemo(() => {
    const groups = new Map<string, OpsOrderDetail["items"]>();
    for (const item of detail?.items ?? []) {
      const dept = item.department ?? "Sem departamento";
      groups.set(dept, [...(groups.get(dept) ?? []), item]);
    }
    return [...groups.entries()];
  }, [detail]);

  function confirmItem(item: OpsOrderDetail["items"][number], ean?: string) {
    if (!detail) return;
    const local = picked[item.id];
    const qty = Number(local?.qty ?? item.quantity);
    const grams = local?.grams ? Number(local.grams) : undefined;
    const status =
      item.sale_mode === "weight"
        ? grams && grams > 0
          ? "picked"
          : "partial"
        : qty >= item.quantity
          ? "picked"
          : qty > 0
            ? "partial"
            : "pending";
    void run(
      () =>
        callPicking({
          data: {
            order_id: detail.order.id,
            order_item_id: item.id,
            status,
            picked_quantity: Number.isFinite(qty) ? qty : item.quantity,
            ...(grams !== undefined && Number.isFinite(grams)
              ? { picked_grams: Math.round(grams) }
              : {}),
            ...(local?.notes ? { notes: local.notes } : {}),
            ...(ean ? { ean } : {}),
            ...(item.picking?.version ? { expected_version: item.picking.version } : {}),
          },
        }),
      `Item "${item.product_name}" confirmado na separação.`,
    );
  }

  function markUnavailable(item: OpsOrderDetail["items"][number]) {
    if (!detail) return;
    setExpandedSub(item.id);
    void run(
      () =>
        callPicking({
          data: {
            order_id: detail.order.id,
            order_item_id: item.id,
            status: "unavailable",
            picked_quantity: 0,
          },
        }),
      `Item "${item.product_name}" marcado como indisponível. Escolha um substituto abaixo.`,
    );
  }

  function handleBarcode(codeRaw: string) {
    const code = codeRaw.trim();
    if (!code || !detail) return;
    const item = detail.items.find(
      (i) => i.ean === code || i.sku === code || i.product_id === code,
    );
    if (!item) {
      setNotice({
        kind: "err",
        text: `Código ${code} não corresponde a nenhum item deste pedido.`,
      });
      return;
    }
    setHighlightItem(item.id);
    setBarcode("");
    confirmItem(item, item.ean === code ? code : undefined);
  }

  // BarcodeDetector (feature detect; sem suporte, só o campo manual).
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [scanning, setScanning] = useState(false);
  const barcodeDetectorCtor =
    typeof window !== "undefined"
      ? (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector
      : undefined;
  function stopScan() {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setScanning(false);
  }
  useEffect(() => stopScan, []);
  async function startScan() {
    if (!barcodeDetectorCtor) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment" },
      });
      streamRef.current = stream;
      setScanning(true);
      requestAnimationFrame(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          void videoRef.current.play().catch(() => undefined);
        }
      });
      const detector = new barcodeDetectorCtor({
        formats: ["ean_13", "ean_8", "code_128", "upc_a", "upc_e"],
      });
      const tick = async () => {
        if (!streamRef.current || !videoRef.current) return;
        try {
          const codes = await detector.detect(videoRef.current);
          const value = codes[0]?.rawValue;
          if (value) {
            stopScan();
            handleBarcode(value);
            return;
          }
        } catch {
          /* frame sem código: continua */
        }
        if (streamRef.current) setTimeout(() => void tick(), 300);
      };
      setTimeout(() => void tick(), 300);
    } catch (e) {
      stopScan();
      setNotice({ kind: "err", text: `Câmera indisponível: ${errText(e)}` });
    }
  }

  function printArea(mode: "picking" | "receipt") {
    setPrintMode(mode);
    setTimeout(() => window.print(), 60);
  }

  const items = listQuery.data?.items ?? [];
  const assignees = assigneesQuery.data ?? [];
  const setFilter = (key: keyof Filters) => (value: string) =>
    setFilters((f) => ({ ...f, [key]: value }));

  const orderCard = (order: OpsOrderListItem) => (
    <button
      key={order.id}
      type="button"
      onClick={() => setSelectedId(order.id)}
      className={`block w-full rounded-lg border p-3 text-left text-sm hover:bg-muted ${
        selectedId === order.id ? "border-primary" : "border-border"
      }`}
    >
      <span className="font-semibold">#{order.order_number}</span>{" "}
      <span className="text-muted-foreground">{order.customer_name}</span>
      <br />
      {order.items_count} itens · {formatBRL(order.total)} · {priorityLabel(order.priority)}
      <br />
      <span className="text-muted-foreground">
        {order.fulfillment_type === "pickup" ? "Retirada" : "Entrega"} ·{" "}
        {methodLabel(order.payment_method)} · {when(order.created_at)}
      </span>
    </button>
  );

  return (
    <section className="space-y-4">
      <style>{`@media print { body * { visibility: hidden; } #ops-print-area, #ops-print-area * { visibility: visible; } #ops-print-area { position: absolute; inset: 0; padding: 16px; color: #000; background: #fff; } }`}</style>

      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold">Operação de pedidos</h2>
        <span className="text-sm text-muted-foreground">
          atualiza a cada 15s{listQuery.isFetching ? " · atualizando…" : ""}
        </span>
        <span className="ml-auto flex flex-wrap gap-2">
          <button
            type="button"
            className={view === "table" ? btn : btn2}
            onClick={() => {
              setView("table");
              localStorage.setItem(VIEW_KEY, "table");
            }}
          >
            Tabela
          </button>
          <button
            type="button"
            className={view === "kanban" ? btn : btn2}
            onClick={() => {
              setView("kanban");
              localStorage.setItem(VIEW_KEY, "kanban");
            }}
          >
            Kanban
          </button>
          <label className="inline-flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={soundOn}
              onChange={(e) => {
                setSoundOn(e.target.checked);
                localStorage.setItem(SOUND_KEY, e.target.checked ? "1" : "0");
                if (e.target.checked) beep();
              }}
            />
            Som de pedido novo
          </label>
          <button type="button" className={btn2} onClick={() => void invalidate()}>
            Recarregar
          </button>
        </span>
      </div>

      {newOrderIds.length > 0 && (
        <div role="alert" className="rounded-xl border border-primary bg-primary/10 p-3 text-sm">
          <strong>Novo pedido:</strong> {newOrderIds.map((n) => `#${n}`).join(", ")}{" "}
          <button type="button" className={btn2} onClick={() => setNewOrderIds([])}>
            Entendi
          </button>
        </div>
      )}

      {notice && (
        <div
          role={notice.kind === "err" ? "alert" : "status"}
          className={`rounded-xl border p-3 text-sm ${
            notice.kind === "err" ? "border-destructive" : "border-border"
          }`}
        >
          {notice.text}{" "}
          {isConflict && (
            <button
              type="button"
              className={btn2}
              onClick={() => {
                setNotice(null);
                detailIdRef.current = null;
                void invalidate();
              }}
            >
              Recarregar pedido
            </button>
          )}
          <button type="button" className={btn2} onClick={() => setNotice(null)}>
            Fechar
          </button>
        </div>
      )}

      {listQuery.data && !listQuery.data.ops_migration_applied && (
        <p className="rounded-xl border border-border p-3 text-sm">
          Migration da Fase 25 ainda não aplicada: estados exibidos são o legado mapeado, prioridade
          “Normal” e sem responsável. Separação, substituições e estados operacionais novos ficam
          disponíveis após a migration.
        </p>
      )}
      {listQuery.data && !listQuery.data.payment_migration_applied && (
        <p className="text-sm text-muted-foreground">
          Status financeiro indisponível (migration 0015 não aplicada): filtro financeiro retorna
          vazio em vez de inventar pagamento.
        </p>
      )}
      {listQuery.data?.truncated && (
        <p className="text-sm text-muted-foreground">
          Lista truncada nos 500 pedidos mais recentes do filtro — refine período/busca.
        </p>
      )}

      <div className={`${card} grid gap-2 sm:grid-cols-3 lg:grid-cols-5`}>
        <input
          className={input}
          placeholder="Buscar cliente, telefone ou nº do pedido"
          value={filters.search}
          onChange={(e) => setFilter("search")(e.target.value)}
        />
        <select
          className={input}
          value={filters.status}
          onChange={(e) => setFilter("status")(e.target.value)}
          aria-label="Status operacional"
        >
          <option value="">Todos os estados</option>
          {Object.entries(OPS_LABEL as Record<string, string>).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        <label className="text-sm">
          De{" "}
          <input
            type="date"
            className={input}
            value={filters.from}
            onChange={(e) => setFilter("from")(e.target.value)}
          />
        </label>
        <label className="text-sm">
          Até{" "}
          <input
            type="date"
            className={input}
            value={filters.to}
            onChange={(e) => setFilter("to")(e.target.value)}
          />
        </label>
        <select
          className={input}
          value={filters.payment_method}
          onChange={(e) => setFilter("payment_method")(e.target.value)}
          aria-label="Método de pagamento"
        >
          <option value="">Pagamento: todos</option>
          {OPS_PAYMENT_METHODS.map((m) => (
            <option key={m} value={m}>
              {OPS_PAYMENT_METHOD_LABEL[m]}
            </option>
          ))}
        </select>
        <select
          className={input}
          value={filters.payment_status}
          onChange={(e) => setFilter("payment_status")(e.target.value)}
          aria-label="Status financeiro"
        >
          <option value="">Financeiro: todos</option>
          {OPS_PAYMENT_STATUSES.map((s) => (
            <option key={s} value={s}>
              {OPS_PAYMENT_STATUS_LABEL[s]}
            </option>
          ))}
        </select>
        <select
          className={input}
          value={filters.fulfillment_type}
          onChange={(e) => setFilter("fulfillment_type")(e.target.value)}
          aria-label="Entrega ou retirada"
        >
          <option value="">Entrega/retirada: todos</option>
          {FULFILLMENT_TYPES.map((f) => (
            <option key={f} value={f}>
              {FULFILLMENT_LABEL[f]}
            </option>
          ))}
        </select>
        <select
          className={input}
          value={filters.assignee_id}
          onChange={(e) => setFilter("assignee_id")(e.target.value)}
          aria-label="Responsável"
        >
          <option value="">Responsável: todos</option>
          {assignees.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name ?? a.id.slice(0, 8)}
            </option>
          ))}
        </select>
        <select
          className={input}
          value={filters.priority}
          onChange={(e) => setFilter("priority")(e.target.value)}
          aria-label="Prioridade"
        >
          <option value="">Prioridade: todas</option>
          {OPS_PRIORITIES.map((p) => (
            <option key={p} value={p}>
              {OPS_PRIORITY_LABEL[p]}
            </option>
          ))}
        </select>
        <button type="button" className={btn2} onClick={() => setFilters(EMPTY_FILTERS)}>
          Limpar filtros
        </button>
      </div>

      {listQuery.isLoading ? (
        <Loading label="Carregando pedidos..." />
      ) : listQuery.error ? (
        <p role="alert" className="text-sm">
          {errText(listQuery.error)}
        </p>
      ) : items.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nenhum pedido neste filtro.</p>
      ) : view === "table" ? (
        <div className={`${card} overflow-x-auto p-0`}>
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border">
                <th scope="col" className={th}>
                  Pedido
                </th>
                <th scope="col" className={th}>
                  Cliente
                </th>
                <th scope="col" className={th}>
                  Estado
                </th>
                <th scope="col" className={th}>
                  Prioridade
                </th>
                <th scope="col" className={th}>
                  Responsável
                </th>
                <th scope="col" className={th}>
                  Tipo
                </th>
                <th scope="col" className={th}>
                  Pagamento
                </th>
                <th scope="col" className={th}>
                  Itens
                </th>
                <th scope="col" className={th}>
                  Total
                </th>
                <th scope="col" className={th}>
                  Criado
                </th>
                <th scope="col" className={th} />
              </tr>
            </thead>
            <tbody>
              {items.map((order) => (
                <tr
                  key={order.id}
                  className={`border-b border-border ${selectedId === order.id ? "bg-muted" : ""}`}
                >
                  <td className={td}>#{order.order_number}</td>
                  <td className={td}>
                    {order.customer_name}
                    <br />
                    <span className="text-muted-foreground">{order.customer_phone}</span>
                  </td>
                  <td className={td}>
                    {order.operational_status_label}
                    <br />
                    <span className="text-muted-foreground">{order.status}</span>
                  </td>
                  <td className={td}>{priorityLabel(order.priority)}</td>
                  <td className={td}>{order.assignee_name ?? "—"}</td>
                  <td className={td}>
                    {order.fulfillment_type === "pickup"
                      ? "Retirada"
                      : order.fulfillment_type === "delivery"
                        ? "Entrega"
                        : "Entrega (legado)"}
                    <br />
                    <span className="text-muted-foreground">
                      {order.delivery_date ?? ""} {order.delivery_slot ?? ""}
                    </span>
                  </td>
                  <td className={td}>
                    {methodLabel(order.payment_method)}
                    <br />
                    <span className="text-muted-foreground">
                      {paymentStatusLabel(order.payment_status)}
                    </span>
                  </td>
                  <td className={td}>
                    {order.items_count} ({order.items_quantity} un)
                  </td>
                  <td className={td}>{formatBRL(order.total)}</td>
                  <td className={td}>{when(order.created_at)}</td>
                  <td className={td}>
                    <button type="button" className={btn2} onClick={() => setSelectedId(order.id)}>
                      Abrir
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="grid gap-3 md:grid-cols-3 xl:grid-cols-5">
          {Object.entries(OPS_LABEL as Record<string, string>).map(([status, label]) => {
            const column = items.filter((i) => i.operational_status === status);
            return (
              <div key={status} className={card}>
                <h3 className="mb-2 text-sm font-semibold">
                  {label} ({column.length})
                </h3>
                <div className="space-y-2">{column.map(orderCard)}</div>
              </div>
            );
          })}
          {items.some((i) => !(i.operational_status in (OPS_LABEL as Record<string, string>))) && (
            <div className={card}>
              <h3 className="mb-2 text-sm font-semibold">Outro estado</h3>
              <div className="space-y-2">
                {items
                  .filter((i) => !(i.operational_status in (OPS_LABEL as Record<string, string>)))
                  .map(orderCard)}
              </div>
            </div>
          )}
        </div>
      )}

      {selectedId && (
        <div className={`${card} space-y-4`}>
          {detailQuery.isLoading ? (
            <Loading label="Carregando pedido..." />
          ) : detailQuery.error ? (
            <p role="alert" className="text-sm">
              {errText(detailQuery.error)}
            </p>
          ) : detail ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-base font-semibold">
                  Pedido #{detail.order.order_number} — {detail.order.customer_name}
                </h3>
                <span className="text-sm text-muted-foreground">
                  {detail.order.operational_status_label} · legado {detail.order.status}
                  {detail.order.ops_version !== null ? ` · versão ${detail.order.ops_version}` : ""}
                </span>
                <span className="ml-auto flex flex-wrap gap-2">
                  <button type="button" className={btn2} onClick={() => printArea("picking")}>
                    Imprimir lista de separação
                  </button>
                  <button type="button" className={btn2} onClick={() => printArea("receipt")}>
                    Imprimir comprovante
                  </button>
                  <button type="button" className={btn2} onClick={() => setSelectedId(null)}>
                    Fechar
                  </button>
                </span>
              </div>

              <div className="grid gap-2 text-sm sm:grid-cols-2 lg:grid-cols-4">
                <p>
                  <strong>Telefone:</strong> {detail.order.customer_phone}
                  <br />
                  <strong>Tipo:</strong>{" "}
                  {detail.order.fulfillment_type === "pickup" ? "Retirada" : "Entrega"}
                  <br />
                  <strong>Endereço:</strong> {detail.order.delivery_address ?? "—"}
                  <br />
                  <strong>Instruções:</strong> {detail.order.delivery_instructions ?? "—"}
                </p>
                <p>
                  <strong>Data/faixa:</strong> {detail.order.delivery_date ?? "—"}{" "}
                  {detail.order.delivery_slot ?? ""}
                  <br />
                  <strong>Obs. do cliente:</strong> {detail.order.notes ?? "—"}
                  <br />
                  <strong>Preferência de substituição:</strong>{" "}
                  {detail.order.substitution_preference ?? "—"}
                </p>
                <p>
                  <strong>Subtotal:</strong> {formatBRL(detail.order.subtotal)}
                  <br />
                  <strong>Frete:</strong> {formatBRL(detail.order.delivery_fee)}
                  <br />
                  <strong>Desconto:</strong> {formatBRL(detail.order.discount)}
                  <br />
                  <strong>Total:</strong> {formatBRL(detail.order.total)}
                </p>
                <p>
                  <strong>Pagamento:</strong> {methodLabel(detail.order.payment_method)}
                  <br />
                  <strong>Financeiro:</strong> {paymentStatusLabel(detail.order.payment_status)}
                  <br />
                  <strong>Criado:</strong> {when(detail.order.created_at)}
                </p>
              </div>

              <div className="flex flex-wrap items-end gap-2">
                <label className="text-sm">
                  Responsável
                  <select
                    className={`${input} block`}
                    value={detail.order.assignee_id ?? ""}
                    disabled={busy}
                    onChange={(e) =>
                      void run(
                        () =>
                          callAssign({
                            data: {
                              id: detail.order.id,
                              assignee_id: e.target.value || null,
                              ...(detail.order.ops_version !== null
                                ? { expected_version: detail.order.ops_version }
                                : {}),
                            },
                          }),
                        "Responsável atualizado.",
                      )
                    }
                  >
                    <option value="">Sem responsável</option>
                    {assignees.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name ?? a.id.slice(0, 8)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="text-sm">
                  Prioridade
                  <select
                    className={`${input} block`}
                    value={detail.order.priority}
                    disabled={busy}
                    onChange={(e) =>
                      void run(
                        () =>
                          callAssign({
                            data: {
                              id: detail.order.id,
                              priority: e.target.value,
                              ...(detail.order.ops_version !== null
                                ? { expected_version: detail.order.ops_version }
                                : {}),
                            },
                          }),
                        "Prioridade atualizada.",
                      )
                    }
                  >
                    {OPS_PRIORITIES.map((p) => (
                      <option key={p} value={p}>
                        {OPS_PRIORITY_LABEL[p]}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="text-sm">
                  Motivo da transição (opcional)
                  <input
                    className={`${input} block`}
                    value={transitionReason}
                    onChange={(e) => setTransitionReason(e.target.value)}
                    placeholder="ex.: cliente pediu cancelamento"
                  />
                </label>
                <span className="flex flex-wrap gap-2">
                  {nextOpsStatuses(
                    detail.order.operational_status,
                    detail.order.fulfillment_type,
                  ).map((to) => (
                    <button
                      key={to}
                      type="button"
                      className={to === "cancelled" ? btn2 : btn}
                      disabled={busy}
                      onClick={() => {
                        if (
                          to === "cancelled" &&
                          !window.confirm(`Cancelar o pedido #${detail.order.order_number}?`)
                        )
                          return;
                        void run(
                          () =>
                            callTransition({
                              data: {
                                id: detail.order.id,
                                to,
                                ...(detail.order.ops_version !== null
                                  ? { expected_version: detail.order.ops_version }
                                  : {}),
                                ...(transitionReason.trim()
                                  ? { reason: transitionReason.trim() }
                                  : {}),
                              },
                            }),
                          `Pedido movido para "${opsLabel(to)}".`,
                        );
                      }}
                    >
                      {opsLabel(to)}
                    </button>
                  ))}
                </span>
              </div>

              <div className="flex flex-wrap items-end gap-2">
                <label className="text-sm">
                  Código de barras / SKU do item
                  <input
                    className={`${input} block`}
                    value={barcode}
                    onChange={(e) => setBarcode(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") handleBarcode(barcode);
                    }}
                    placeholder="Bipe ou digite e pressione Enter"
                  />
                </label>
                <button
                  type="button"
                  className={btn2}
                  disabled={busy || !barcode.trim()}
                  onClick={() => handleBarcode(barcode)}
                >
                  Confirmar pelo código
                </button>
                {barcodeDetectorCtor &&
                  (scanning ? (
                    <button type="button" className={btn2} onClick={stopScan}>
                      Parar câmera
                    </button>
                  ) : (
                    <button type="button" className={btn2} onClick={() => void startScan()}>
                      Ler com a câmera
                    </button>
                  ))}
              </div>
              {scanning && (
                <video ref={videoRef} className="max-h-64 w-full rounded-md" muted playsInline />
              )}
              {!detail.picking_available && (
                <p className="text-sm text-muted-foreground">
                  Tabela de separação ainda não existe (migration da Fase 25): confirmar itens vai
                  falhar com a mensagem do servidor até ela ser aplicada.
                </p>
              )}

              <div className="space-y-4">
                <h4 className="font-semibold">Separação por departamento</h4>
                {groupedItems.map(([dept, deptItems]) => (
                  <div key={dept}>
                    <h5 className="mb-1 text-sm font-semibold">{dept}</h5>
                    <div className="overflow-x-auto">
                      <table className="w-full text-sm">
                        <thead>
                          <tr className="border-b border-border">
                            <th scope="col" className={th}>
                              Produto
                            </th>
                            <th scope="col" className={th}>
                              Solicitado
                            </th>
                            <th scope="col" className={th}>
                              Separado
                            </th>
                            <th scope="col" className={th}>
                              Estoque
                            </th>
                            <th scope="col" className={th}>
                              EAN/SKU
                            </th>
                            <th scope="col" className={th}>
                              Obs.
                            </th>
                            <th scope="col" className={th}>
                              Estado
                            </th>
                            <th scope="col" className={th} />
                          </tr>
                        </thead>
                        <tbody>
                          {deptItems.map((item) => {
                            const local = picked[item.id] ?? { qty: "", grams: "", notes: "" };
                            const suggestions = detail.suggestions_by_item[item.id] ?? [];
                            return (
                              <tr
                                key={item.id}
                                className={`border-b border-border ${
                                  highlightItem === item.id ? "bg-primary/10" : ""
                                }`}
                              >
                                <td className={td}>
                                  {item.product_name}
                                  {item.variant_name ? ` (${item.variant_name})` : ""}
                                  <br />
                                  <span className="text-muted-foreground">
                                    {item.product_brand ?? ""} · {formatBRL(item.unit_price)}
                                  </span>
                                  {expandedSub === item.id && (
                                    <span className="mt-2 block space-y-1">
                                      <select
                                        className={input}
                                        value={subChoice[item.id] ?? ""}
                                        onChange={(e) =>
                                          setSubChoice((s) => ({
                                            ...s,
                                            [item.id]: e.target.value,
                                          }))
                                        }
                                        aria-label="Produto substituto"
                                      >
                                        <option value="">Substituto da mesma categoria…</option>
                                        {suggestions.map((s) => (
                                          <option key={s.product_id} value={s.product_id}>
                                            {s.name} — {formatBRL(s.price)}
                                            {s.stock !== null ? ` (estoque ${s.stock})` : ""}
                                          </option>
                                        ))}
                                      </select>
                                      {suggestions.length === 0 && (
                                        <span className="block text-muted-foreground">
                                          Sem alternativa ativa com estoque nesta categoria.
                                        </span>
                                      )}
                                      <input
                                        className={input}
                                        placeholder="Motivo da substituição"
                                        value={subReason[item.id] ?? ""}
                                        onChange={(e) =>
                                          setSubReason((s) => ({
                                            ...s,
                                            [item.id]: e.target.value,
                                          }))
                                        }
                                      />
                                      <button
                                        type="button"
                                        className={btn2}
                                        disabled={busy || !subChoice[item.id]}
                                        onClick={() =>
                                          void run(
                                            () =>
                                              callRequestSub({
                                                data: {
                                                  order_id: detail.order.id,
                                                  order_item_id: item.id,
                                                  substitute_product_id: subChoice[item.id],
                                                  ...(subReason[item.id]?.trim()
                                                    ? { reason: subReason[item.id]?.trim() }
                                                    : {}),
                                                },
                                              }),
                                            "Substituição solicitada.",
                                          )
                                        }
                                      >
                                        Solicitar substituição
                                      </button>
                                    </span>
                                  )}
                                </td>
                                <td className={td}>
                                  {item.quantity}
                                  {item.sale_mode === "weight" && item.estimated_grams
                                    ? ` (${item.estimated_grams} g est.)`
                                    : ""}
                                </td>
                                <td className={td}>
                                  <input
                                    type="number"
                                    min="0"
                                    step="any"
                                    className={`${input} w-24`}
                                    value={local.qty}
                                    onChange={(e) =>
                                      setPicked((p) => ({
                                        ...p,
                                        [item.id]: { ...local, qty: e.target.value },
                                      }))
                                    }
                                    aria-label="Quantidade separada"
                                  />
                                  {item.sale_mode === "weight" && (
                                    <input
                                      type="number"
                                      min="0"
                                      step="1"
                                      className={`${input} mt-1 w-24`}
                                      value={local.grams}
                                      onChange={(e) =>
                                        setPicked((p) => ({
                                          ...p,
                                          [item.id]: { ...local, grams: e.target.value },
                                        }))
                                      }
                                      placeholder="peso (g)"
                                      aria-label="Peso separado em gramas"
                                    />
                                  )}
                                </td>
                                <td className={td}>{item.stock ?? "—"}</td>
                                <td className={td}>
                                  {item.ean ?? "—"}
                                  <br />
                                  <span className="text-muted-foreground">{item.sku ?? ""}</span>
                                </td>
                                <td className={td}>
                                  <input
                                    className={`${input} w-36`}
                                    value={local.notes}
                                    onChange={(e) =>
                                      setPicked((p) => ({
                                        ...p,
                                        [item.id]: { ...local, notes: e.target.value },
                                      }))
                                    }
                                    placeholder="obs. da separação"
                                    aria-label="Observação da separação"
                                  />
                                </td>
                                <td className={td}>
                                  {item.picking
                                    ? ((PICKING_STATUS_LABEL as Record<string, string>)[
                                        item.picking.status
                                      ] ?? item.picking.status)
                                    : "A separar"}
                                </td>
                                <td className={td}>
                                  <span className="flex flex-wrap gap-1">
                                    <button
                                      type="button"
                                      className={btn2}
                                      disabled={busy}
                                      onClick={() => confirmItem(item)}
                                    >
                                      Confirmar item
                                    </button>
                                    <button
                                      type="button"
                                      className={btn2}
                                      disabled={busy}
                                      onClick={() => markUnavailable(item)}
                                    >
                                      Indisponível
                                    </button>
                                  </span>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ))}
              </div>

              <div className="grid gap-4 lg:grid-cols-2">
                <div>
                  <h4 className="mb-2 font-semibold">Substituições</h4>
                  {!detail.substitutions_available ? (
                    <p className="text-sm text-muted-foreground">
                      Tabela de substituições ainda não existe (migration da Fase 25).
                    </p>
                  ) : detail.substitutions.length === 0 ? (
                    <p className="text-sm text-muted-foreground">
                      Nenhuma substituição neste pedido.
                    </p>
                  ) : (
                    <ul className="space-y-2 text-sm">
                      {detail.substitutions.map((sub) => (
                        <li key={sub.id} className="rounded-lg border border-border p-2">
                          {detail.items.find((i) => i.id === sub.order_item_id)?.product_name ??
                            "Item"}{" "}
                          → {sub.substitute_name ?? sub.substitute_product_id ?? "—"} · {sub.status}
                          {sub.reason ? ` · ${sub.reason}` : ""}
                          <br />
                          <span className="text-muted-foreground">
                            {when(sub.created_at)}
                            {sub.decided_at ? ` · decidida ${when(sub.decided_at)}` : ""}
                          </span>
                          {sub.status === "pending" && (
                            <span className="ml-2 inline-flex flex-wrap items-center gap-2">
                              <label className="inline-flex items-center gap-1 text-xs">
                                <input
                                  type="checkbox"
                                  checked={!!customerDecided[sub.id]}
                                  onChange={(e) =>
                                    setCustomerDecided((s) => ({
                                      ...s,
                                      [sub.id]: e.target.checked,
                                    }))
                                  }
                                />
                                Cliente autorizou
                              </label>
                              <label className="inline-flex items-center gap-1 text-xs">
                                <input
                                  type="checkbox"
                                  checked={!!financialApproved[sub.id]}
                                  onChange={(e) =>
                                    setFinancialApproved((s) => ({
                                      ...s,
                                      [sub.id]: e.target.checked,
                                    }))
                                  }
                                />
                                Diferença financeira aprovada
                              </label>
                              <button
                                type="button"
                                className={btn2}
                                disabled={busy}
                                onClick={() =>
                                  void run(
                                    () =>
                                      callDecideSub({
                                        data: {
                                          substitution_id: sub.id,
                                          decision: "approved",
                                          decision_source: customerDecided[sub.id]
                                            ? "customer"
                                            : "admin",
                                          approved_action: "substitute",
                                          financial_approved: !!financialApproved[sub.id],
                                        },
                                      }),
                                    "Substituição aprovada.",
                                  )
                                }
                              >
                                Aprovar
                              </button>
                              <button
                                type="button"
                                className={btn2}
                                disabled={busy}
                                onClick={() =>
                                  void run(
                                    () =>
                                      callDecideSub({
                                        data: {
                                          substitution_id: sub.id,
                                          decision: "rejected",
                                          decision_source: customerDecided[sub.id]
                                            ? "customer"
                                            : "admin",
                                        },
                                      }),
                                    "Substituição recusada.",
                                  )
                                }
                              >
                                Recusar
                              </button>
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                <div>
                  <h4 className="mb-2 font-semibold">Nota interna</h4>
                  <textarea
                    className={`${input} min-h-24 w-full`}
                    value={noteText}
                    onChange={(e) => setNoteText(e.target.value)}
                    placeholder="Visível só para a equipe (order_internal_notes)."
                  />
                  <button
                    type="button"
                    className={`${btn2} mt-1`}
                    disabled={busy}
                    onClick={() =>
                      void run(
                        () => callNote({ data: { id: detail.order.id, notes: noteText } }),
                        "Nota interna salva.",
                      )
                    }
                  >
                    Salvar nota
                  </button>

                  <h4 className="mb-2 mt-4 font-semibold">Histórico</h4>
                  {!detail.events_available ? (
                    <p className="text-sm text-muted-foreground">
                      Tabela de eventos ainda não existe (migration da Fase 25).
                    </p>
                  ) : detail.events.length === 0 ? (
                    <p className="text-sm text-muted-foreground">Nenhum evento registrado.</p>
                  ) : (
                    <ul className="space-y-1 text-sm">
                      {detail.events.map((event, index) => (
                        <li key={event.id || index}>
                          {when(event.created_at)} · {event.event_type}
                          {event.from_status || event.to_status
                            ? ` · ${event.from_status ?? "—"} → ${event.to_status ?? "—"}`
                            : ""}
                          {event.note ? ` · ${event.note}` : ""}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>

              {/* Área de impressão (lista de separação ou comprovante). */}
              <div id="ops-print-area" className="hidden print:block">
                {printMode === "picking" ? (
                  <>
                    <h3>
                      Lista de separação — Pedido #{detail.order.order_number} (
                      {detail.order.customer_name})
                    </h3>
                    {groupedItems.map(([dept, deptItems]) => (
                      <div key={dept}>
                        <h4>{dept}</h4>
                        <ul>
                          {deptItems.map((item) => (
                            <li key={item.id}>
                              ☐ {item.quantity}× {item.product_name}
                              {item.variant_name ? ` (${item.variant_name})` : ""}
                              {item.sale_mode === "weight" && item.estimated_grams
                                ? ` — ~${item.estimated_grams} g`
                                : ""}
                              {item.ean ? ` — EAN ${item.ean}` : ""}
                              {item.sku ? ` — SKU ${item.sku}` : ""}
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </>
                ) : (
                  <>
                    <h3>Comprovante — Pedido #{detail.order.order_number}</h3>
                    <p>
                      {detail.order.customer_name} · {detail.order.customer_phone}
                      <br />
                      {detail.order.fulfillment_type === "pickup"
                        ? "Retirada"
                        : (detail.order.delivery_address ?? "Entrega")}
                      <br />
                      {detail.order.delivery_date ?? ""} {detail.order.delivery_slot ?? ""}
                    </p>
                    <ul>
                      {detail.items.map((item) => (
                        <li key={item.id}>
                          {item.quantity}× {item.product_name} — {formatBRL(item.subtotal)}
                        </li>
                      ))}
                    </ul>
                    <p>
                      Subtotal {formatBRL(detail.order.subtotal)} · Frete{" "}
                      {formatBRL(detail.order.delivery_fee)} · Desconto{" "}
                      {formatBRL(detail.order.discount)}
                      <br />
                      <strong>Total {formatBRL(detail.order.total)}</strong> ·{" "}
                      {methodLabel(detail.order.payment_method)} ·{" "}
                      {paymentStatusLabel(detail.order.payment_status)}
                    </p>
                  </>
                )}
              </div>
            </>
          ) : null}
        </div>
      )}
    </section>
  );
}
