import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Loading } from "@/components/Loading";
import {
  adjustStock,
  authorizeStockReturn,
  getStockOverview,
  importStockAdjustments,
  listStockLots,
  listStockMovements,
  saveStockLot,
  startInventoryCount,
  submitInventoryCount,
  updateStockSettings,
} from "@/lib/stock.functions";
import * as stockCore from "@/lib/stock-core";

/**
 * Painel de Estoque (Fase 20) — aba "Estoque" do /admin.
 * Contrato em docs/FASE20-ESTOQUE-RESERVAS-INVENTARIO.md.
 *
 * Modelo exibido: disponível = físico − reservado − bloqueado. Estoque
 * desconhecido (não controlado) aparece como "desconhecido", nunca como
 * zero nem infinito; vender ou não nesse estado é a policy da loja
 * (configuração abaixo), aplicada no servidor.
 *
 * Nada aqui simula sucesso: toda escrita vai para as server functions de
 * `@/lib/stock.functions` (admin validado no servidor + RLS) e a tela só
 * confirma depois da resposta. Se a migration da Fase 20 ainda não foi
 * aplicada no ambiente, o painel mostra o erro real e o aviso de
 * limitação — sem números inventados.
 *
 * As respostas são normalizadas de forma tolerante (snake_case/camelCase,
 * `{ rows: [...] }` ou lista direta), no mesmo padrão da MediaCenter,
 * para a UI não quebrar se um campo mudar de nome na frente do servidor.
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

type StockRow = {
  key: string;
  productId: string;
  variantId: string | undefined;
  name: string;
  variantName: string | undefined;
  sku: string | undefined;
  ean: string | undefined;
  unit: string | undefined;
  /** Físico (on_hand). null = desconhecido/não controlado. */
  onHand: number | null;
  reserved: number;
  blocked: number;
  /** Disponível calculado/enviado. null quando o físico é desconhecido. */
  available: number | null;
  minStock: number | null;
  unknown: boolean;
  status: string | undefined;
  lowStock: boolean;
};

type StockSettings = {
  unknownPolicy: string;
  ttlMinutes: number | undefined;
  erpSource: string;
  allowLocalAdjustments: boolean;
};

type Movement = {
  id: string;
  at: string | undefined;
  productName: string;
  type: string;
  quantity: number | undefined;
  reason: string | undefined;
  actor: string | undefined;
  orderRef: string | undefined;
  balanceAfter: number | undefined;
};

type Lot = {
  id: string;
  productId: string | undefined;
  productName: string;
  code: string;
  quantity: number | undefined;
  expiresAt: string | undefined;
  receivedAt: string | undefined;
  status: string;
  supplier: string | undefined;
};

type CountItem = {
  key: string;
  productId: string;
  variantId: string | undefined;
  name: string;
  expected: number | null;
  counted: string;
};

type CsvPreview = {
  text: string;
  display: { ref: string; quantity: string; mode: string; reason: string }[];
  errors: string[];
  totalRows: number;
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
  /relation|table|does not exist|schema cache|42P01|PGRST|not found|migration|estoque|indispon/i.test(
    msg,
  );

function normalizeRow(raw: unknown): StockRow | null {
  const r = rec(raw);
  const productId = str(r["product_id"]) ?? str(r["productId"]) ?? str(r["id"]);
  if (!productId) return null;
  const variantId = str(r["variant_id"]) ?? str(r["variantId"]);
  const onHand =
    num(r["physical_qty"]) ??
    num(r["on_hand"]) ??
    num(r["onHand"]) ??
    num(r["physical"]) ??
    num(r["stock"]) ??
    null;
  const reserved = num(r["reserved"]) ?? num(r["reserved_qty"]) ?? 0;
  const blocked = num(r["blocked"]) ?? num(r["blocked_qty"]) ?? 0;
  const unknown =
    r["unknown"] === true ||
    r["controlled"] === false ||
    r["is_unknown"] === true ||
    onHand === null;
  const available =
    num(r["available"]) ??
    num(r["available_qty"]) ??
    (onHand === null ? null : onHand - reserved - blocked);
  return {
    key: variantId ? `${productId}|${variantId}` : productId,
    productId,
    variantId,
    name: str(r["product_name"]) ?? str(r["name"]) ?? productId,
    variantName: str(r["variant_name"]) ?? str(r["variantName"]),
    sku: str(r["sku"]),
    ean: str(r["ean"]),
    unit: str(r["unit"]),
    onHand,
    reserved,
    blocked,
    // Disponível confirmado pode existir mesmo sem físico conhecido.
    available,
    minStock: num(r["min_stock"]) ?? num(r["minStock"]) ?? num(r["minimum"]) ?? null,
    unknown,
    status: str(r["status"]),
    lowStock: r["low_stock"] === true,
  };
}

function normalizeSettings(raw: unknown): StockSettings {
  const top = rec(raw);
  const s = rec(top["settings"] ?? top["config"] ?? top["stock_settings"] ?? top);
  const ttlSeconds = num(s["reservation_ttl_seconds"]);
  return {
    unknownPolicy: str(s["unknown_stock_policy"]) ?? str(s["unknownStockPolicy"]) ?? "confirm",
    ttlMinutes:
      num(s["reservation_ttl_minutes"]) ??
      num(s["reservationTtlMinutes"]) ??
      (ttlSeconds != null ? Math.round(ttlSeconds / 60) : undefined),
    erpSource:
      str(s["erp_source_of_truth"]) ??
      str(s["stock_source_of_truth"]) ??
      str(s["source_of_truth"]) ??
      "nexapdv",
    allowLocalAdjustments: s["allow_local_adjustments"] !== false,
  };
}

function normalizeMovement(raw: unknown, i: number): Movement {
  const r = rec(raw);
  return {
    id: str(r["id"]) ?? `mov-${i}`,
    at: str(r["created_at"]) ?? str(r["createdAt"]) ?? str(r["occurred_at"]),
    productName:
      str(r["product_name"]) ?? str(r["name"]) ?? str(r["product_id"]) ?? str(r["sku"]) ?? "—",
    type: str(r["movement_type"]) ?? str(r["type"]) ?? str(r["kind"]) ?? "adjustment",
    quantity: num(r["quantity_delta"]) ?? num(r["quantity"]) ?? num(r["delta"]) ?? num(r["qty"]),
    reason: str(r["reason"]) ?? str(r["note"]) ?? str(r["notes"]),
    actor: str(r["created_by_name"]) ?? str(r["source"]) ?? str(r["reference_type"]),
    orderRef: str(r["order_number"]) ?? str(r["order_id"]) ?? str(r["reference_id"]),
    balanceAfter: num(r["balance_after"]) ?? num(r["on_hand_after"]) ?? num(r["resulting_on_hand"]),
  };
}

function normalizeLot(raw: unknown, i: number): Lot {
  const r = rec(raw);
  return {
    id: str(r["id"]) ?? `lot-${i}`,
    productId: str(r["product_id"]) ?? str(r["productId"]),
    productName: str(r["product_name"]) ?? str(r["name"]) ?? str(r["product_id"]) ?? "—",
    code: str(r["lot_code"]) ?? str(r["code"]) ?? str(r["batch"]) ?? "—",
    quantity: num(r["quantity"]) ?? num(r["qty"]) ?? num(r["on_hand"]),
    expiresAt: str(r["expires_at"]) ?? str(r["expiry_date"]) ?? str(r["expiration_date"]),
    receivedAt: str(r["received_at"]) ?? str(r["receivedAt"]),
    status: str(r["status"]) ?? "active",
    supplier: str(r["supplier"]),
  };
}

// ---------------------------------------------------------------------------
// Labels e CSV do core (frente paralela): usa o que existir em
// @/lib/stock-core (parseStockCsv/stockCsvExport/labels) e cai para
// rótulos locais/CSV simples se um nome divergir — a tela não quebra.
// ---------------------------------------------------------------------------

const core = stockCore as unknown as Record<string, unknown>;

function coreLabels(names: string[]): Record<string, string> {
  for (const n of names) {
    const v = core[n];
    if (v && typeof v === "object") {
      const out: Record<string, string> = {};
      for (const [k, val] of Object.entries(v as Rec)) if (typeof val === "string") out[k] = val;
      if (Object.keys(out).length) return out;
    }
  }
  return {};
}

const MOVEMENT_LABEL: Record<string, string> = {
  entry: "Entrada",
  in: "Entrada",
  adjustment: "Ajuste",
  loss: "Perda/quebra",
  block: "Bloqueio",
  unblock: "Desbloqueio",
  reserve: "Reserva",
  reserved: "Reserva",
  release: "Liberação de reserva",
  released: "Liberação de reserva",
  commit: "Baixa (separação/entrega)",
  committed: "Baixa (separação/entrega)",
  sale: "Venda",
  return: "Devolução",
  inventory: "Inventário",
  import: "Importação CSV",
  expire: "Reserva expirada",
  ...coreLabels(["STOCK_MOVEMENT_LABELS", "STOCK_MOVEMENT_LABEL", "MOVEMENT_TYPE_LABEL"]),
};

const POLICY_LABEL: Record<string, string> = {
  unavailable: "Bloquear venda até informar o estoque",
  confirm: "Vender estoque desconhecido só com confirmação",
  allow: "Permitir venda (estoque não controlado)",
  warn: "Permitir com aviso de disponibilidade a confirmar",
  block: "Bloquear venda até informar o estoque",
  ...coreLabels(["UNKNOWN_STOCK_POLICY_LABELS"]),
};

const ERP_SOURCE_LABEL: Record<string, string> = {
  nexapdv: "NexaPDV é a fonte oficial do físico",
  erp: "ERP é a fonte oficial do físico",
  nexxa: "Este e-commerce (Mercado Matos) é a fonte oficial do físico",
  manual: "Manual neste painel (sem ERP)",
};

const STATUS_LABEL: Record<string, string> = {
  unknown: "Estoque desconhecido",
  out: "Sem estoque",
  low: "Estoque baixo",
  ok: "Em estoque",
  ...coreLabels(["STOCK_STATUS_LABELS"]),
};

const LOT_STATUS_LABEL: Record<string, string> = {
  active: "Ativo",
  blocked: "Bloqueado",
  expired: "Vencido",
  consumed: "Consumido",
  depleted: "Esgotado",
};

/**
 * Tipos manuais do servidor (STOCK_ADJUST_TYPES) e como a quantidade
 * digitada é enviada: entry/block/unblock/loss/expiry/exit sempre
 * positiva (o servidor aplica o sinal); adjustment é variação com
 * sinal, ou saldo absoluto no modo "set" (definir saldo contado).
 */
const ADJUST_TYPES = [
  ["entry", "Entrada (compra/recebimento)", "delta", 1],
  ["adjustment", "Ajuste manual (+/−)", "delta", 0],
  ["set_balance", "Definir saldo contado", "set", 1],
  ["loss", "Perda/quebra", "delta", -1],
  ["expiry", "Vencimento", "delta", -1],
  ["exit", "Saída manual", "delta", -1],
  ["block", "Bloquear quantidade", "delta", 1],
  ["unblock", "Desbloquear quantidade", "delta", 1],
] as const;

function parseCsvPreview(
  text: string,
  knownProducts: { id: string; sku: string | null; ean: string | null }[],
): CsvPreview {
  const parse = core["parseStockCsv"];
  if (typeof parse !== "function")
    return {
      text,
      display: [],
      errors: ["Parser de CSV do core indisponível nesta build; importação bloqueada."],
      totalRows: 0,
    };
  // parseStockCsv(text, { knownProducts }) resolve sku/ean e acusa
  // produto inexistente/duplicidade já na prévia; o servidor revalida.
  const out: unknown = (parse as (t: string, o?: unknown) => unknown)(text, { knownProducts });
  const r = rec(out);
  const errors = arr(r["errors"]).map((e) => {
    const er = rec(e);
    const line = num(er["line"]);
    const msg = str(er["message"]) ?? errText(e);
    return line != null ? `Linha ${line}: ${msg}` : msg;
  });
  for (const d of arr(r["duplicates"])) {
    const dr = rec(d);
    errors.push(
      `Linha ${num(dr["line"]) ?? "?"}: produto repetido (primeira vez na linha ${num(dr["firstLine"]) ?? "?"}).`,
    );
  }
  const display = arr(r["rows"]).map((raw) => {
    const row = rec(raw);
    return {
      ref: str(row["sku"]) ?? str(row["product_id"]) ?? str(row["ean"]) ?? "—",
      quantity: String(row["quantity"] ?? "—"),
      mode: str(row["mode"]) ?? "set",
      reason: str(row["reason"]) ?? "",
    };
  });
  return { text, display, errors, totalRows: num(r["totalRows"]) ?? display.length };
}

function buildExportCsv(rows: StockRow[]): string {
  const exp = core["stockCsvExport"];
  if (typeof exp === "function") {
    const out: unknown = (exp as (r: unknown) => unknown)(
      rows.map((r) => ({
        product_id: r.productId,
        name: r.name,
        sku: r.sku ?? null,
        ean: r.ean ?? null,
        physical_qty: r.onHand,
        reserved_qty: r.reserved,
        blocked_qty: r.blocked,
        available_qty: r.available,
        min_stock: r.minStock,
      })),
    );
    if (typeof out === "string" && out.trim()) return out;
    const csv = str(rec(out)["csv"]);
    if (csv) return csv;
  }
  const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const head =
    "product_id;variant_id;nome;sku;ean;fisico;reservado;bloqueado;disponivel;minimo;desconhecido";
  const lines = rows.map((r) =>
    [
      r.productId,
      r.variantId ?? "",
      r.name,
      r.sku ?? "",
      r.ean ?? "",
      r.onHand ?? "",
      r.reserved,
      r.blocked,
      r.available ?? "",
      r.minStock ?? "",
      r.unknown ? "sim" : "nao",
    ]
      .map(esc)
      .join(";"),
  );
  return [head, ...lines].join("\n");
}

// ---------------------------------------------------------------------------
// Helpers de tela
// ---------------------------------------------------------------------------

const fmtQty = (n: number | null | undefined) =>
  n == null ? "—" : n.toLocaleString("pt-BR", { maximumFractionDigits: 3 });

const fmtDate = (iso: string | undefined) => {
  if (!iso) return "—";
  const d = new Date(iso.length <= 10 ? `${iso}T12:00` : iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString("pt-BR");
};

const fmtDateTime = (iso: string | undefined) => {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString("pt-BR");
};

/** Dias até vencer (negativo = vencido); null sem data válida. */
function daysToExpire(iso: string | undefined): number | null {
  if (!iso) return null;
  const d = new Date(iso.length <= 10 ? `${iso}T12:00` : iso);
  if (Number.isNaN(d.getTime())) return null;
  const today = new Date();
  today.setHours(12, 0, 0, 0);
  return Math.round((d.getTime() - today.getTime()) / 86_400_000);
}

const parseQtyInput = (v: string): number | null => {
  const n = Number(v.trim().replace(/\./g, "").replace(",", "."));
  return v.trim() && Number.isFinite(n) ? n : null;
};

type ServerCall = (arg?: { data: unknown }) => Promise<unknown>;
type Notice = { kind: "ok" | "err"; text: string } | null;
type Filter = "all" | "low" | "unknown" | "reserved" | "blocked";

// ---------------------------------------------------------------------------
// Componente principal
// ---------------------------------------------------------------------------

export function StockPanel({ initialFocus }: { initialFocus?: string } = {}) {
  const qc = useQueryClient();
  // Chamadas via useServerFn (mesmo padrão do /admin e da MediaCenter). O
  // cast desacopla a UI do formato exato do validador de cada função; os
  // payloads levam os campos canônicos + aliases (os schemas do admin
  // descartam campos desconhecidos).
  const callOverview = useServerFn(getStockOverview) as unknown as ServerCall;
  const callMovements = useServerFn(listStockMovements) as unknown as ServerCall;
  const callAdjust = useServerFn(adjustStock) as unknown as ServerCall;
  const callSaveLot = useServerFn(saveStockLot) as unknown as ServerCall;
  const callLots = useServerFn(listStockLots) as unknown as ServerCall;
  const callSettings = useServerFn(updateStockSettings) as unknown as ServerCall;
  const callStartCount = useServerFn(startInventoryCount) as unknown as ServerCall;
  const callSubmitCount = useServerFn(submitInventoryCount) as unknown as ServerCall;
  const callImport = useServerFn(importStockAdjustments) as unknown as ServerCall;
  const callReturn = useServerFn(authorizeStockReturn) as unknown as ServerCall;

  const [notice, setNotice] = useState<Notice>(null);
  // Chave de idempotência por formulário: mesma chave em retry da mesma
  // intenção (não duplica saldo), nova chave após sucesso.
  const idemRef = useRef<Record<string, string>>({});
  const idem = (form: string) => (idemRef.current[form] ??= `stock-${form}-${crypto.randomUUID()}`);
  const idemReset = (form: string) => delete idemRef.current[form];
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<Filter>(initialFocus === "reposicao" ? "low" : "all");

  const overview = useQuery({
    queryKey: ["admin", "stock", "overview"],
    queryFn: async () => {
      // Schema pagina em até 200; busca as páginas seguintes até o total
      // (teto de segurança de 25 páginas = 5000, igual ao servidor).
      const first = await callOverview({ data: { limit: 200, offset: 0, status: "all" } });
      const items = [...pickList(first, ["items", "rows", "products", "data"])];
      const total = num(rec(first)["total"]) ?? items.length;
      for (let offset = items.length; offset < total && offset < 5000; offset += 200) {
        const page = await callOverview({ data: { limit: 200, offset, status: "all" } });
        const pageItems = pickList(page, ["items", "rows", "products", "data"]);
        if (!pageItems.length) break;
        items.push(...pageItems);
      }
      return {
        rows: items.map(normalizeRow).filter((r): r is StockRow => r !== null),
        settings: normalizeSettings(first),
        total,
        truncated: rec(first)["truncated"] === true || total > items.length,
      };
    },
    retry: false,
  });
  const lotsQuery = useQuery({
    queryKey: ["admin", "stock", "lots"],
    queryFn: async () =>
      pickList(await callLots({ data: { limit: 200 } }), ["items", "rows", "lots", "data"]).map(
        normalizeLot,
      ),
    enabled: overview.isSuccess,
    retry: false,
  });
  const movementsQuery = useQuery({
    queryKey: ["admin", "stock", "movements"],
    queryFn: async () =>
      pickList(await callMovements({ data: { limit: 200 } }), [
        "items",
        "rows",
        "movements",
        "data",
      ]).map(normalizeMovement),
    enabled: overview.isSuccess,
    retry: false,
  });

  const rows = useMemo(() => overview.data?.rows ?? [], [overview.data]);
  const lots = useMemo(() => lotsQuery.data ?? [], [lotsQuery.data]);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["admin", "stock"] });
    void qc.invalidateQueries({ queryKey: ["admin", "dash"] });
  };
  const fail = (e: unknown) => setNotice({ kind: "err", text: errText(e) });
  const done = (text: string) => {
    setNotice({ kind: "ok", text });
    refresh();
  };

  // --- ajuste manual -------------------------------------------------------
  const [adjKey, setAdjKey] = useState("");
  const [adjType, setAdjType] = useState<string>("entry");
  const [adjQty, setAdjQty] = useState("");
  const [adjReason, setAdjReason] = useState("");
  const adjustMutation = useMutation({
    mutationFn: (payload: Rec) => callAdjust({ data: payload }),
    onSuccess: () => {
      idemReset("adjust");
      setAdjQty("");
      setAdjReason("");
      done("Movimentação registrada. O saldo foi recarregado do servidor.");
    },
    onError: fail,
  });
  const submitAdjust = () => {
    const row = rows.find((r) => r.key === adjKey) ?? rows[0];
    const qty = parseQtyInput(adjQty);
    const spec = ADJUST_TYPES.find(([k]) => k === adjType) ?? ADJUST_TYPES[0];
    const [, label, mode, sign] = spec;
    if (!row) return setNotice({ kind: "err", text: "Escolha um produto." });
    if (qty === null || qty === 0)
      return setNotice({ kind: "err", text: "Informe uma quantidade diferente de zero." });
    if (sign !== 0 && qty < 0)
      return setNotice({
        kind: "err",
        text: "Quantidade negativa só no ajuste manual (+/−); nos demais tipos informe valor positivo.",
      });
    if (mode === "set" && qty < 0)
      return setNotice({ kind: "err", text: "Saldo contado não pode ser negativo." });
    if (adjReason.trim().length < 3)
      return setNotice({
        kind: "err",
        text: "Informe o motivo (mínimo 3 caracteres) — ele fica no histórico.",
      });
    // Saída/perda/bloqueio: quantidade positiva, o servidor aplica o sinal.
    const quantity = sign === 0 ? qty : Math.abs(qty);
    if (
      (sign < 0 || adjType === "block" || quantity < 0) &&
      !window.confirm(
        `${label} de ${fmtQty(Math.abs(qty))} em “${row.name}”? Isso altera a disponibilidade na loja e fica registrado no histórico.`,
      )
    )
      return;
    adjustMutation.mutate({
      product_id: row.productId,
      ...(row.variantId ? { variant_id: row.variantId } : {}),
      mode,
      quantity,
      movement_type: adjType === "set_balance" ? "adjustment" : adjType,
      reason: adjReason.trim(),
      idempotency_key: idem("adjust"),
    });
  };

  // --- lotes ---------------------------------------------------------------
  const [lotId, setLotId] = useState<string | undefined>(undefined);
  const [lotKey, setLotKey] = useState("");
  const [lotCode, setLotCode] = useState("");
  const [lotQty, setLotQty] = useState("");
  const [lotExpires, setLotExpires] = useState("");
  const [lotReceived, setLotReceived] = useState("");
  const [lotSupplier, setLotSupplier] = useState("");
  const [lotStatus, setLotStatus] = useState("active");
  const lotMutation = useMutation({
    mutationFn: (payload: Rec) => callSaveLot({ data: payload }),
    onSuccess: () => {
      setLotId(undefined);
      setLotCode("");
      setLotQty("");
      setLotExpires("");
      setLotReceived("");
      setLotSupplier("");
      setLotStatus("active");
      done("Lote salvo.");
    },
    onError: fail,
  });
  const submitLot = () => {
    const row = rows.find((r) => r.key === lotKey) ?? rows[0];
    const qty = parseQtyInput(lotQty);
    if (!row) return setNotice({ kind: "err", text: "Escolha um produto para o lote." });
    if (!lotCode.trim()) return setNotice({ kind: "err", text: "Informe o código do lote." });
    if (qty === null || qty < 0)
      return setNotice({ kind: "err", text: "Informe a quantidade do lote (zero ou mais)." });
    if (lotReceived && lotExpires && lotReceived > lotExpires)
      return setNotice({ kind: "err", text: "Validade anterior ao recebimento." });
    lotMutation.mutate({
      ...(lotId ? { id: lotId } : {}),
      product_id: row.productId,
      ...(row.variantId ? { variant_id: row.variantId } : {}),
      lot_code: lotCode.trim(),
      quantity: qty,
      ...(lotExpires ? { expires_at: lotExpires } : {}),
      ...(lotReceived ? { received_at: lotReceived } : {}),
      ...(lotSupplier.trim() ? { supplier: lotSupplier.trim() } : {}),
      status: lotStatus,
    });
  };

  // --- inventário ----------------------------------------------------------
  const [countId, setCountId] = useState<string | undefined>(undefined);
  const [countItems, setCountItems] = useState<CountItem[] | null>(null);
  const [countReason, setCountReason] = useState("");
  const [countResult, setCountResult] = useState<string | null>(null);
  const startCountMutation = useMutation({
    mutationFn: () =>
      callStartCount({
        data: { scope: "all", ...(countReason.trim() ? { notes: countReason.trim() } : {}) },
      }),
    onSuccess: (raw) => {
      const r = rec(raw);
      setCountId(str(rec(r["count"])["id"]) ?? str(r["count_id"]) ?? str(r["id"]));
      const items = pickList(raw, ["items", "rows", "products", "data"])
        .map((item) => {
          const row = normalizeRow(item);
          if (!row) return null;
          const expected =
            num(rec(item)["expected_qty"]) ??
            num(rec(item)["expected_quantity"]) ??
            num(rec(item)["expected"]) ??
            row.onHand;
          return {
            key: row.key,
            productId: row.productId,
            variantId: row.variantId,
            name: row.variantName ? `${row.name} — ${row.variantName}` : row.name,
            expected,
            counted: expected === null ? "" : String(expected),
          } satisfies CountItem;
        })
        .filter((i): i is CountItem => i !== null);
      setCountItems(
        items.length
          ? items
          : rows.map((row) => ({
              key: row.key,
              productId: row.productId,
              variantId: row.variantId,
              name: row.variantName ? `${row.name} — ${row.variantName}` : row.name,
              expected: row.onHand,
              counted: row.onHand === null ? "" : String(row.onHand),
            })),
      );
      setCountResult(null);
      setNotice({
        kind: "ok",
        text: "Contagem iniciada. Confira fisicamente e ajuste os valores contados antes de enviar.",
      });
    },
    onError: fail,
  });
  const submitCountMutation = useMutation({
    mutationFn: (payload: Rec) => callSubmitCount({ data: payload }),
    onSuccess: (raw) => {
      const r = rec(raw);
      const summary = rec(r["summary"]);
      const applied = arr(r["applied"]).length;
      const failed = arr(r["failed"]);
      setCountResult(
        `Inventário ${r["status"] === "completed" ? "concluído" : "enviado (segue aberto)"}: ` +
          `${num(summary["total"]) ?? 0} item(ns), ${num(summary["shortage"]) ?? 0} falta(s), ` +
          `${num(summary["surplus"]) ?? 0} sobra(s), ${num(summary["unknown"]) ?? 0} sem saldo conhecido, ` +
          `${applied} ajuste(s) aplicado(s)` +
          (failed.length
            ? `, ${failed.length} com falha: ${failed
                .map((f) => str(rec(f)["error"]) ?? "erro")
                .slice(0, 3)
                .join("; ")}`
            : "."),
      );
      if (r["status"] === "completed") {
        idemReset("count");
        setCountItems(null);
        setCountId(undefined);
      }
      done("Contagem enviada e saldos recarregados do servidor.");
    },
    onError: fail,
  });
  const submitCount = () => {
    if (!countItems) return;
    if (!countId)
      return setNotice({
        kind: "err",
        text: "Contagem sem identificador do servidor — inicie uma nova contagem.",
      });
    const items = countItems
      .map((i) => ({ item: i, counted: parseQtyInput(i.counted) }))
      .filter((x) => x.counted !== null && (x.counted as number) >= 0);
    if (!items.length)
      return setNotice({ kind: "err", text: "Informe ao menos uma quantidade contada." });
    if (items.length > 500)
      return setNotice({
        kind: "err",
        text: `Máximo de 500 itens por envio (${items.length} contados). Conte por escopo menor.`,
      });
    const divergent = items.filter(
      (x) => x.item.expected !== null && x.counted !== x.item.expected,
    ).length;
    if (
      !window.confirm(
        `Enviar e fechar a contagem de ${items.length} item(ns), com ${divergent} divergência(s)? As divergências viram ajuste de inventário no histórico e alteram o físico.`,
      )
    )
      return;
    submitCountMutation.mutate({
      count_id: countId,
      items: items.map(({ item, counted }) => ({
        product_id: item.productId,
        ...(item.variantId ? { variant_id: item.variantId } : {}),
        counted_qty: counted,
      })),
      finalize: true,
      idempotency_key: idem("count"),
    });
  };

  // --- CSV -----------------------------------------------------------------
  const [csvPreview, setCsvPreview] = useState<CsvPreview | null>(null);
  const [csvName, setCsvName] = useState("");
  const [importReason, setImportReason] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const importMutation = useMutation({
    mutationFn: (payload: Rec) => callImport({ data: payload }),
    onSuccess: (raw) => {
      const r = rec(raw);
      const applied = arr(r["applied"]).length;
      const failed = arr(r["failed"]);
      idemReset("import");
      setCsvPreview(null);
      setCsvName("");
      done(
        `Importação concluída: ${applied} linha(s) aplicada(s)` +
          (failed.length
            ? `, ${failed.length} com falha: ${failed
                .map(
                  (f) => `linha ${num(rec(f)["line"]) ?? "?"} (${str(rec(f)["error"]) ?? "erro"})`,
                )
                .slice(0, 3)
                .join("; ")}`
            : "."),
      );
    },
    onError: fail,
  });
  const onCsvFile = async (file: File) => {
    try {
      const text = await file.text();
      setCsvName(file.name);
      setCsvPreview(
        parseCsvPreview(
          text,
          rows.map((r) => ({ id: r.productId, sku: r.sku ?? null, ean: r.ean ?? null })),
        ),
      );
      setNotice(null);
    } catch {
      setNotice({ kind: "err", text: "Não foi possível ler o arquivo CSV." });
    }
  };
  const submitImport = () => {
    if (!csvPreview?.display.length) return;
    if (csvPreview.errors.length)
      return setNotice({
        kind: "err",
        text: "Corrija os erros da prévia antes de importar — o servidor aborta o arquivo inteiro com erro.",
      });
    if (importReason.trim() && importReason.trim().length < 3)
      return setNotice({ kind: "err", text: "Motivo da importação: mínimo 3 caracteres." });
    if (
      !window.confirm(
        `Importar ${csvPreview.display.length} linha(s) de ajuste de estoque? Cada linha vira movimentação no histórico; confira a prévia antes.`,
      )
    )
      return;
    importMutation.mutate({
      text: csvPreview.text,
      mode: "confirm",
      ...(importReason.trim() ? { reason: importReason.trim() } : {}),
      idempotency_key: idem("import"),
    });
  };
  const exportCsv = (exportRows: StockRow[]) => {
    const csv = buildExportCsv(exportRows);
    const blob = new Blob([csv.charCodeAt(0) === 0xfeff ? csv : `\uFEFF${csv}`], {
      type: "text/csv;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "estoque.csv";
    a.click();
    URL.revokeObjectURL(url);
  };

  // --- configuração ---
  const settings = overview.data?.settings;
  const [policy, setPolicy] = useState("confirm");
  const [ttlMin, setTtlMin] = useState("");
  const [erpSource, setErpSource] = useState("nexapdv");
  const [allowLocal, setAllowLocal] = useState(true);
  const settingsKey = settings ? JSON.stringify(settings) : "";
  useEffect(() => {
    if (!settings) return;
    setPolicy(settings.unknownPolicy);
    setTtlMin(settings.ttlMinutes != null ? String(settings.ttlMinutes) : "");
    setErpSource(settings.erpSource);
    setAllowLocal(settings.allowLocalAdjustments);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settingsKey]);
  const settingsMutation = useMutation({
    mutationFn: (payload: Rec) => callSettings({ data: payload }),
    onSuccess: () => done("Configuração de estoque salva."),
    onError: fail,
  });
  const submitSettings = () => {
    const ttlNum = ttlMin.trim() ? Number(ttlMin.replace(",", ".")) : undefined;
    if (ttlNum !== undefined && (!Number.isFinite(ttlNum) || ttlNum < 1 || ttlNum > 10080))
      return setNotice({
        kind: "err",
        text: "TTL da reserva deve ficar entre 1 minuto e 7 dias (10080 minutos).",
      });
    if (
      policy !== settings?.unknownPolicy &&
      (policy === "unavailable" ||
        policy === "block" ||
        settings?.unknownPolicy === "unavailable") &&
      !window.confirm(
        "Mudar a regra do estoque desconhecido altera o que a loja vende a partir de agora. Confirmar?",
      )
    )
      return;
    settingsMutation.mutate({
      unknown_stock_policy: policy,
      ...(ttlNum !== undefined ? { reservation_ttl_minutes: Math.round(ttlNum) } : {}),
      erp_source_of_truth: erpSource,
      allow_local_adjustments: allowLocal,
    });
  };

  // --- devolução autorizada ---
  const [retOrder, setRetOrder] = useState("");
  const [retKey, setRetKey] = useState("");
  const [retQty, setRetQty] = useState("");
  const [retReason, setRetReason] = useState("");
  const [retCondition, setRetCondition] = useState("resellable");
  const returnMutation = useMutation({
    mutationFn: (payload: Rec) => callReturn({ data: payload }),
    onSuccess: () => {
      idemReset("return");
      setRetOrder("");
      setRetQty("");
      setRetReason("");
      done("Devolução autorizada e registrada. Confira o histórico de movimentações.");
    },
    onError: fail,
  });
  const submitReturn = () => {
    if (!retOrder.trim())
      return setNotice({ kind: "err", text: "Informe o número ou ID do pedido entregue." });
    if (retReason.trim().length < 3)
      return setNotice({ kind: "err", text: "Informe o motivo (mínimo 3 caracteres)." });
    const row = rows.find((r) => r.key === retKey);
    const qty = parseQtyInput(retQty);
    if (row && (qty === null || qty <= 0))
      return setNotice({
        kind: "err",
        text: "Com produto escolhido, informe a quantidade devolvida (maior que zero).",
      });
    if (
      !window.confirm(
        `Autorizar a devolução do pedido ${retOrder.trim()}${row ? ` — ${fmtQty(qty)} × “${row.name}”` : " (itens do pedido)"} (${retCondition === "resellable" ? "volta à prateleira" : "não volta ao saldo vendável"})? Só pedido já entregue pode ser devolvido; o servidor valida.`,
      )
    )
      return;
    const orderRef = retOrder.trim();
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderRef);
    returnMutation.mutate({
      ...(isUuid ? { order_id: orderRef } : { order_number: orderRef }),
      ...(row
        ? {
            items: [
              {
                product_id: row.productId,
                ...(row.variantId ? { variant_id: row.variantId } : {}),
                quantity: qty,
              },
            ],
          }
        : {}),
      condition: retCondition,
      restock: retCondition === "resellable",
      reason: retReason.trim(),
      idempotency_key: idem("return"),
    });
  };

  // --- histórico -------------------------------------------------------------
  const [movSearch, setMovSearch] = useState("");
  const [movType, setMovType] = useState("");
  const movements = useMemo(() => {
    const term = movSearch.trim().toLowerCase();
    return (movementsQuery.data ?? []).filter(
      (m) =>
        (!movType || m.type === movType) &&
        (!term ||
          `${m.productName} ${m.reason ?? ""} ${m.orderRef ?? ""}`.toLowerCase().includes(term)),
    );
  }, [movementsQuery.data, movSearch, movType]);

  // --- derivados da disponibilidade -----------------------------------------
  const isLow = (r: StockRow) =>
    r.lowStock || (r.available !== null && r.minStock !== null && r.available <= r.minStock);
  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (
        term &&
        !`${r.name} ${r.variantName ?? ""} ${r.sku ?? ""} ${r.ean ?? ""} ${r.productId}`
          .toLowerCase()
          .includes(term)
      )
        return false;
      if (filter === "low") return isLow(r);
      if (filter === "unknown") return r.unknown;
      if (filter === "reserved") return r.reserved > 0;
      if (filter === "blocked") return r.blocked > 0;
      return true;
    });
  }, [rows, search, filter]);

  const expiringLots = lots.filter((l) => {
    const d = daysToExpire(l.expiresAt);
    return d !== null && d <= 30;
  });
  const busy =
    adjustMutation.isPending ||
    lotMutation.isPending ||
    settingsMutation.isPending ||
    returnMutation.isPending ||
    importMutation.isPending ||
    startCountMutation.isPending ||
    submitCountMutation.isPending;

  const productOptions = (id: string, value: string, set: (v: string) => void, label: string) => (
    <label className="block text-sm" htmlFor={id}>
      <span className="mb-1 block font-medium">{label}</span>
      <select id={id} className={input} value={value} onChange={(e) => set(e.target.value)}>
        <option value="">Escolha o produto…</option>
        {rows.map((r) => (
          <option key={r.key} value={r.key}>
            {r.name}
            {r.variantName ? ` — ${r.variantName}` : ""}
            {r.sku ? ` (${r.sku})` : ""}
          </option>
        ))}
      </select>
    </label>
  );

  const field = (id: string, label: string, el: React.ReactNode, help?: string) => (
    <div>
      <label className="block text-sm" htmlFor={id}>
        <span className="mb-1 block font-medium">{label}</span>
        {el}
      </label>
      {help && <p className="mt-1 text-xs text-muted-foreground">{help}</p>}
    </div>
  );

  if (overview.isLoading) return <Loading label="Carregando estoque..." />;
  if (overview.isError) {
    const msg = errText(overview.error);
    return (
      <div className={`${card} space-y-3`} role="alert">
        <h2 className="font-semibold">Estoque indisponível neste ambiente</h2>
        <p className="text-sm text-muted-foreground">
          {looksUnavailable(msg)
            ? "Provável migration da Fase 20 ainda não aplicada (reservas, lotes, inventário e movimentações). Nada é simulado aqui: aplique a migration em ambiente identificado, com backup e homologação, e recarregue."
            : "Não foi possível carregar o estoque. Nenhum número é exibido sem confirmação do servidor."}
        </p>
        <p className="text-sm text-destructive">{msg}</p>
        <button type="button" className={btn2} onClick={() => void overview.refetch()}>
          Tentar de novo
        </button>
      </div>
    );
  }

  const stat = (label: string, value: string | number, hint?: string) => (
    <div className={card}>
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-xl font-bold">{value}</p>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold">Estoque, reservas e inventário</h2>
        <p className="text-sm text-muted-foreground">
          Disponível = físico − reservado − bloqueado. Estoque desconhecido não é zero: é produto
          sem controle, e a regra de venda dele está na configuração abaixo.
        </p>
      </div>

      {overview.data?.truncated && (
        <p role="status" className="rounded-lg bg-muted/60 p-3 text-sm">
          Mostrando {rows.length} de {overview.data.total} itens (teto de leitura do servidor). Use
          a busca/filtros; o resumo completo é do servidor.
        </p>
      )}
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

      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        {stat(
          "Itens controlados",
          rows.filter((r) => !r.unknown).length,
          `${rows.length} no total`,
        )}
        {stat("Desconhecidos", rows.filter((r) => r.unknown).length, "sem controle de estoque")}
        {stat("Abaixo do mínimo", rows.filter(isLow).length, "disponível ≤ mínimo")}
        {stat(
          "Reservado",
          fmtQty(rows.reduce((s, r) => s + r.reserved, 0)),
          "pedidos ainda não baixados",
        )}
        {stat("Lotes vencendo (30d)", expiringLots.length, "inclui vencidos")}
      </div>

      {rows.some(isLow) && (
        <div className={card} role="alert">
          <h3 className="mb-2 font-semibold">Alerta de estoque mínimo</h3>
          <ul className="space-y-1 text-sm">
            {rows.filter(isLow).map((r) => (
              <li key={r.key}>
                {r.name}
                {r.variantName ? ` — ${r.variantName}` : ""}: disponível {fmtQty(r.available)}{" "}
                (mínimo {fmtQty(r.minStock)})
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Disponibilidade */}
      <section className={`${card} space-y-3`} aria-labelledby="stock-availability">
        <h3 id="stock-availability" className="font-semibold">
          Disponibilidade
        </h3>
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-56 flex-1">
            {field(
              "stock-search",
              "Buscar por nome, SKU, EAN ou código",
              <input
                id="stock-search"
                className={input}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Ex.: arroz, 789…"
              />,
            )}
          </div>
          <div className="flex flex-wrap gap-1" role="group" aria-label="Filtrar disponibilidade">
            {(
              [
                ["all", "Todos"],
                ["low", "Abaixo do mínimo"],
                ["unknown", "Desconhecido"],
                ["reserved", "Com reserva"],
                ["blocked", "Bloqueado"],
              ] as [Filter, string][]
            ).map(([k, l]) => (
              <button
                key={k}
                type="button"
                aria-pressed={filter === k}
                onClick={() => setFilter(k)}
                className={`rounded-full px-3 py-1.5 text-sm font-semibold ${
                  filter === k ? "bg-primary text-primary-foreground" : "bg-muted"
                }`}
              >
                {l}
              </button>
            ))}
          </div>
          <button type="button" className={btn2} onClick={() => exportCsv(filtered)}>
            Exportar CSV ({filtered.length})
          </button>
          <button type="button" className={btn2} onClick={refresh} disabled={busy}>
            Atualizar
          </button>
        </div>
        {filtered.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Nenhum item neste filtro.{" "}
            {rows.length === 0 && "O servidor não retornou itens de estoque."}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <caption className="sr-only">
                Estoque físico, reservado, bloqueado, disponível e mínimo por produto
              </caption>
              <thead className="bg-muted text-left">
                <tr>
                  <th scope="col" className={th}>
                    Produto
                  </th>
                  <th scope="col" className={th}>
                    Físico
                  </th>
                  <th scope="col" className={th}>
                    Reservado
                  </th>
                  <th scope="col" className={th}>
                    Bloqueado
                  </th>
                  <th scope="col" className={th}>
                    Disponível
                  </th>
                  <th scope="col" className={th}>
                    Mínimo
                  </th>
                  <th scope="col" className={th}>
                    Situação
                  </th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((r) => (
                  <tr key={r.key} className="border-t border-border">
                    <td className={td}>
                      {r.name}
                      {r.variantName ? ` — ${r.variantName}` : ""}
                      <div className="text-xs text-muted-foreground">
                        {[r.sku && `SKU ${r.sku}`, r.ean && `EAN ${r.ean}`, r.unit]
                          .filter(Boolean)
                          .join(" · ") || r.productId}
                      </div>
                    </td>
                    <td className={td}>{r.unknown ? "desconhecido" : fmtQty(r.onHand)}</td>
                    <td className={td}>{fmtQty(r.reserved)}</td>
                    <td className={td}>{fmtQty(r.blocked)}</td>
                    <td className={`${td} font-semibold`}>
                      {r.available === null ? "—" : fmtQty(r.available)}
                    </td>
                    <td className={td}>{fmtQty(r.minStock)}</td>
                    <td className={td}>
                      {(() => {
                        const status =
                          r.status ??
                          (r.unknown
                            ? "unknown"
                            : isLow(r)
                              ? "low"
                              : r.available !== null && r.available <= 0
                                ? "out"
                                : "ok");
                        const danger = status === "low" || status === "out";
                        return (
                          <span
                            className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
                              danger ? "bg-destructive/15 text-destructive" : "bg-muted"
                            }`}
                          >
                            {STATUS_LABEL[status] ?? status}
                          </span>
                        );
                      })()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Movimentação manual */}
      <section className={`${card} space-y-3`} aria-labelledby="stock-adjust">
        <h3 id="stock-adjust" className="font-semibold">
          Entrada, ajuste, perda e bloqueio
        </h3>
        <p className="text-sm text-muted-foreground">
          Toda movimentação exige motivo e fica no histórico. Bloqueio não apaga o físico: só tira
          da disponibilidade (ex.: avaria em conferência, separação para outro canal).
        </p>
        <div className="grid gap-3 md:grid-cols-4">
          {productOptions("adj-product", adjKey, setAdjKey, "Produto")}
          {field(
            "adj-type",
            "Tipo",
            <select
              id="adj-type"
              className={input}
              value={adjType}
              onChange={(e) => setAdjType(e.target.value)}
            >
              {ADJUST_TYPES.map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>,
          )}
          {field(
            "adj-qty",
            "Quantidade",
            <input
              id="adj-qty"
              className={input}
              inputMode="decimal"
              value={adjQty}
              onChange={(e) => setAdjQty(e.target.value)}
              placeholder={adjType === "adjustment" ? "Ex.: 5 ou -3" : "Ex.: 12"}
            />,
            adjType === "adjustment"
              ? "Ajuste é a diferença (+ entra, − sai), não o saldo final."
              : adjType === "set_balance"
                ? "Informe o saldo físico contado (valor absoluto)."
                : undefined,
          )}
          {field(
            "adj-reason",
            "Motivo (obrigatório)",
            <input
              id="adj-reason"
              className={input}
              value={adjReason}
              onChange={(e) => setAdjReason(e.target.value)}
              placeholder="Ex.: nota do fornecedor, quebra no manuseio"
            />,
          )}
        </div>
        <button type="button" className={btn} disabled={busy} onClick={submitAdjust}>
          {adjustMutation.isPending ? "Registrando..." : "Registrar movimentação"}
        </button>
      </section>

      {/* Lotes e validade */}
      <section className={`${card} space-y-3`} aria-labelledby="stock-lots">
        <h3 id="stock-lots" className="font-semibold">
          Lotes e validade
        </h3>
        {lotsQuery.isLoading ? (
          <Loading label="Carregando lotes..." />
        ) : lotsQuery.isError ? (
          <p role="alert" className="text-sm text-destructive">
            Lotes indisponíveis: {errText(lotsQuery.error)}
            {looksUnavailable(errText(lotsQuery.error)) &&
              " (provável migration da Fase 20 não aplicada)."}
          </p>
        ) : lots.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nenhum lote cadastrado.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <caption className="sr-only">Lotes com quantidade e validade</caption>
              <thead className="bg-muted text-left">
                <tr>
                  <th scope="col" className={th}>
                    Produto
                  </th>
                  <th scope="col" className={th}>
                    Lote
                  </th>
                  <th scope="col" className={th}>
                    Quantidade
                  </th>
                  <th scope="col" className={th}>
                    Validade
                  </th>
                  <th scope="col" className={th}>
                    Recebido em
                  </th>
                  <th scope="col" className={th}>
                    Situação
                  </th>
                  <th scope="col" className={th} />
                </tr>
              </thead>
              <tbody>
                {[...lots]
                  .sort(
                    (a, b) =>
                      (daysToExpire(a.expiresAt) ?? 99999) - (daysToExpire(b.expiresAt) ?? 99999),
                  )
                  .map((l) => {
                    const d = daysToExpire(l.expiresAt);
                    return (
                      <tr key={l.id} className="border-t border-border">
                        <td className={td}>{l.productName}</td>
                        <td className={td}>{l.code}</td>
                        <td className={td}>{fmtQty(l.quantity)}</td>
                        <td className={td}>
                          {fmtDate(l.expiresAt)}
                          {d !== null && d < 0 && (
                            <span className="ml-2 rounded-full bg-destructive/15 px-2 py-0.5 text-xs font-semibold text-destructive">
                              vencido há {Math.abs(d)}d
                            </span>
                          )}
                          {d !== null && d >= 0 && d <= 30 && (
                            <span className="ml-2 rounded-full bg-muted px-2 py-0.5 text-xs font-semibold">
                              vence em {d}d
                            </span>
                          )}
                        </td>
                        <td className={td}>{fmtDate(l.receivedAt)}</td>
                        <td className={td}>
                          <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-semibold">
                            {LOT_STATUS_LABEL[l.status] ?? l.status}
                          </span>
                          {l.supplier && (
                            <div className="text-xs text-muted-foreground">{l.supplier}</div>
                          )}
                        </td>
                        <td className={td}>
                          <button
                            type="button"
                            className={btn2}
                            aria-label={`Editar lote ${l.code} de ${l.productName}`}
                            onClick={() => {
                              setLotId(l.id.startsWith("lot-") ? undefined : l.id);
                              const row = rows.find((r) => r.productId === l.productId);
                              if (row) setLotKey(row.key);
                              setLotCode(l.code === "—" ? "" : l.code);
                              setLotQty(l.quantity != null ? String(l.quantity) : "");
                              setLotExpires(l.expiresAt?.slice(0, 10) ?? "");
                              setLotReceived(l.receivedAt?.slice(0, 10) ?? "");
                              setLotSupplier(l.supplier ?? "");
                              setLotStatus(l.status);
                            }}
                          >
                            Editar
                          </button>
                        </td>
                      </tr>
                    );
                  })}
              </tbody>
            </table>
          </div>
        )}
        <p className="text-sm text-muted-foreground">
          Cadastrar lote não entra saldo: a entrada é a movimentação acima (evita contar em dobro).
          Lote bloqueado sai da disponibilidade sem apagar o físico.
        </p>
        <div className="grid gap-3 md:grid-cols-4">
          {productOptions("lot-product", lotKey, setLotKey, "Produto do lote")}
          {field(
            "lot-code",
            "Código do lote",
            <input
              id="lot-code"
              className={input}
              value={lotCode}
              onChange={(e) => setLotCode(e.target.value)}
              placeholder="Ex.: L2026-114"
            />,
          )}
          {field(
            "lot-qty",
            "Quantidade",
            <input
              id="lot-qty"
              className={input}
              inputMode="decimal"
              value={lotQty}
              onChange={(e) => setLotQty(e.target.value)}
            />,
          )}
          {field(
            "lot-expires",
            "Validade",
            <input
              id="lot-expires"
              type="date"
              className={input}
              value={lotExpires}
              onChange={(e) => setLotExpires(e.target.value)}
            />,
          )}
          {field(
            "lot-received",
            "Recebido em",
            <input
              id="lot-received"
              type="date"
              className={input}
              value={lotReceived}
              onChange={(e) => setLotReceived(e.target.value)}
            />,
          )}
          {field(
            "lot-supplier",
            "Fornecedor (opcional)",
            <input
              id="lot-supplier"
              className={input}
              value={lotSupplier}
              onChange={(e) => setLotSupplier(e.target.value)}
            />,
          )}
          {field(
            "lot-status",
            "Situação do lote",
            <select
              id="lot-status"
              className={input}
              value={lotStatus}
              onChange={(e) => setLotStatus(e.target.value)}
            >
              {Object.entries(LOT_STATUS_LABEL).map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>,
          )}
        </div>
        <div className="flex gap-2">
          <button type="button" className={btn} disabled={busy} onClick={submitLot}>
            {lotMutation.isPending ? "Salvando..." : lotId ? "Salvar lote" : "Cadastrar lote"}
          </button>
          {lotId && (
            <button
              type="button"
              className={btn2}
              onClick={() => {
                setLotId(undefined);
                setLotCode("");
                setLotQty("");
                setLotExpires("");
                setLotReceived("");
                setLotSupplier("");
                setLotStatus("active");
              }}
            >
              Cancelar edição
            </button>
          )}
        </div>
      </section>

      {/* Inventário */}
      <section className={`${card} space-y-3`} aria-labelledby="stock-inventory">
        <h3 id="stock-inventory" className="font-semibold">
          Inventário (contagem física)
        </h3>
        <p className="text-sm text-muted-foreground">
          Inicie a contagem, confira na prateleira e informe o contado. A divergência (contado −
          sistema) aparece antes do envio e vira ajuste de inventário auditado — nunca edição
          silenciosa de saldo.
        </p>
        {countResult && (
          <p role="status" className="rounded-lg bg-muted/60 p-3 text-sm">
            {countResult}
          </p>
        )}
        {!countItems ? (
          <div className="space-y-3">
            {field(
              "count-reason",
              "Observação da contagem (opcional, enviada ao iniciar)",
              <input
                id="count-reason"
                className={input}
                value={countReason}
                onChange={(e) => setCountReason(e.target.value)}
                placeholder="Ex.: contagem mensal do corredor de mercearia"
              />,
            )}
            <button
              type="button"
              className={btn}
              disabled={busy}
              onClick={() => startCountMutation.mutate()}
            >
              {startCountMutation.isPending ? "Iniciando..." : "Iniciar contagem"}
            </button>
          </div>
        ) : (
          <>
            <div className="max-h-96 overflow-auto">
              <table className="w-full text-sm">
                <caption className="sr-only">Contagem física e divergência por produto</caption>
                <thead className="bg-muted text-left">
                  <tr>
                    <th scope="col" className={th}>
                      Produto
                    </th>
                    <th scope="col" className={th}>
                      Sistema (físico)
                    </th>
                    <th scope="col" className={th}>
                      Contado
                    </th>
                    <th scope="col" className={th}>
                      Divergência
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {countItems.map((item, i) => {
                    const counted = parseQtyInput(item.counted);
                    const diff =
                      counted !== null && item.expected !== null ? counted - item.expected : null;
                    return (
                      <tr key={item.key} className="border-t border-border">
                        <td className={td}>{item.name}</td>
                        <td className={td}>
                          {item.expected === null ? "desconhecido" : fmtQty(item.expected)}
                        </td>
                        <td className={td}>
                          <input
                            className={`${input} w-28`}
                            inputMode="decimal"
                            value={item.counted}
                            aria-label={`Quantidade contada de ${item.name}`}
                            onChange={(e) =>
                              setCountItems((prev) =>
                                prev
                                  ? prev.map((p, j) =>
                                      j === i ? { ...p, counted: e.target.value } : p,
                                    )
                                  : prev,
                              )
                            }
                          />
                        </td>
                        <td className={`${td} ${diff ? "font-semibold text-destructive" : ""}`}>
                          {diff === null ? "—" : diff > 0 ? `+${fmtQty(diff)}` : fmtQty(diff)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="flex gap-2">
              <button type="button" className={btn} disabled={busy} onClick={submitCount}>
                {submitCountMutation.isPending ? "Enviando..." : "Enviar contagem"}
              </button>
              <button
                type="button"
                className={btn2}
                disabled={busy}
                onClick={() => {
                  if (
                    window.confirm(
                      "Descartar esta contagem nesta tela sem enviar? Nenhum saldo muda; o registro da contagem aberta permanece no servidor e o que foi digitado se perde.",
                    )
                  ) {
                    setCountItems(null);
                    setCountId(undefined);
                  }
                }}
              >
                Descartar contagem
              </button>
            </div>
          </>
        )}
      </section>

      {/* Importação CSV */}
      <section className={`${card} space-y-3`} aria-labelledby="stock-csv">
        <h3 id="stock-csv" className="font-semibold">
          Importar ajustes por CSV
        </h3>
        <p className="text-sm text-muted-foreground">
          Colunas esperadas: <code>product_id</code>, <code>sku</code> ou <code>ean</code>,{" "}
          <code>quantity</code>, <code>mode</code> (<code>set</code> = saldo contado, padrão;{" "}
          <code>delta</code> = variação com sinal), <code>reason</code>, <code>lot_code</code> e{" "}
          <code>expires_at</code>. A prévia resolve SKU/EAN e mostra erros/duplicidades antes de
          qualquer gravação; o servidor revalida e aborta o arquivo inteiro se houver erro.
        </p>
        <div className="flex flex-wrap items-end gap-2">
          <label className={`${btn2} cursor-pointer`}>
            {csvName ? `Arquivo: ${csvName}` : "Escolher arquivo CSV"}
            <input
              ref={fileRef}
              type="file"
              accept=".csv,text/csv"
              className="sr-only"
              aria-label="Arquivo CSV de ajustes de estoque"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void onCsvFile(f);
                e.target.value = "";
              }}
            />
          </label>
          <div className="min-w-56 flex-1">
            {field(
              "import-reason",
              "Motivo padrão da importação (opcional)",
              <input
                id="import-reason"
                className={input}
                value={importReason}
                onChange={(e) => setImportReason(e.target.value)}
                placeholder="Ex.: entrada da nota 1234"
              />,
            )}
          </div>
        </div>
        {csvPreview && (
          <div className="space-y-2">
            {csvPreview.errors.length > 0 && (
              <div role="alert" className="rounded-lg border border-destructive/40 p-3 text-sm">
                <p className="mb-1 font-semibold text-destructive">
                  {csvPreview.errors.length} erro(s) na prévia:
                </p>
                <ul className="list-inside list-disc">
                  {csvPreview.errors.slice(0, 20).map((e, i) => (
                    <li key={i}>{e}</li>
                  ))}
                </ul>
                {csvPreview.errors.length > 20 && (
                  <p>…e mais {csvPreview.errors.length - 20} erro(s).</p>
                )}
              </div>
            )}
            {csvPreview.display.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Nenhuma linha válida na prévia — nada será importado.
              </p>
            ) : (
              <>
                <div className="max-h-72 overflow-auto">
                  <table className="w-full text-sm">
                    <caption className="sr-only">Prévia das linhas do CSV de estoque</caption>
                    <thead className="bg-muted text-left">
                      <tr>
                        <th scope="col" className={th}>
                          SKU/código/EAN
                        </th>
                        <th scope="col" className={th}>
                          Quantidade
                        </th>
                        <th scope="col" className={th}>
                          Modo
                        </th>
                        <th scope="col" className={th}>
                          Motivo
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {csvPreview.display.slice(0, 100).map((r, i) => (
                        <tr key={i} className="border-t border-border">
                          <td className={td}>{r.ref}</td>
                          <td className={td}>{r.quantity}</td>
                          <td className={td}>
                            {r.mode === "delta" ? "Variação (+/−)" : "Saldo contado"}
                          </td>
                          <td className={td}>{r.reason || "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {csvPreview.display.length > 100 && (
                  <p className="text-xs text-muted-foreground">
                    Prévia das 100 primeiras de {csvPreview.display.length} linhas.
                  </p>
                )}
                <div className="flex gap-2">
                  <button type="button" className={btn} disabled={busy} onClick={submitImport}>
                    {importMutation.isPending
                      ? "Importando..."
                      : `Confirmar importação (${csvPreview.display.length} linhas)`}
                  </button>
                  <button
                    type="button"
                    className={btn2}
                    disabled={busy}
                    onClick={() => {
                      setCsvPreview(null);
                      setCsvName("");
                    }}
                  >
                    Cancelar
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </section>

      {/* Devolução autorizada */}
      <section className={`${card} space-y-3`} aria-labelledby="stock-return">
        <h3 id="stock-return" className="font-semibold">
          Devolução autorizada (pedido entregue)
        </h3>
        <p className="text-sm text-muted-foreground">
          Só para pedido já entregue — o servidor valida o status. Produto em condição de revenda
          volta à prateleira; avariado/vencido fica registrado sem voltar ao saldo vendável. Sem
          produto escolhido, vale a devolução dos itens do pedido.
        </p>
        <div className="grid gap-3 md:grid-cols-4">
          {field(
            "ret-order",
            "Número ou ID do pedido",
            <input
              id="ret-order"
              className={input}
              value={retOrder}
              onChange={(e) => setRetOrder(e.target.value)}
              placeholder="Ex.: 1042 ou UUID"
            />,
          )}
          {productOptions("ret-product", retKey, setRetKey, "Produto (opcional)")}
          {field(
            "ret-qty",
            "Quantidade devolvida",
            <input
              id="ret-qty"
              className={input}
              inputMode="decimal"
              value={retQty}
              onChange={(e) => setRetQty(e.target.value)}
            />,
          )}
          {field(
            "ret-condition",
            "Condição do produto",
            <select
              id="ret-condition"
              className={input}
              value={retCondition}
              onChange={(e) => setRetCondition(e.target.value)}
            >
              <option value="resellable">Revendável (volta ao estoque)</option>
              <option value="damaged">Avariado (não volta)</option>
              <option value="expired">Vencido (não volta)</option>
            </select>,
          )}
          {field(
            "ret-reason",
            "Motivo (obrigatório)",
            <input
              id="ret-reason"
              className={input}
              value={retReason}
              onChange={(e) => setRetReason(e.target.value)}
              placeholder="Ex.: cliente desistiu, item trocado"
            />,
          )}
        </div>
        <div>
          <button type="button" className={btn} disabled={busy} onClick={submitReturn}>
            {returnMutation.isPending ? "Autorizando..." : "Autorizar devolução"}
          </button>
        </div>
      </section>

      {/* Configuração */}
      <section className={`${card} space-y-3`} aria-labelledby="stock-settings">
        <h3 id="stock-settings" className="font-semibold">
          Configuração
        </h3>
        <div className="grid gap-3 md:grid-cols-3">
          {field(
            "set-policy",
            "Estoque desconhecido (não controlado)",
            <select
              id="set-policy"
              className={input}
              value={policy}
              onChange={(e) => setPolicy(e.target.value)}
            >
              {[...new Set([policy, "unavailable", "confirm", "allow"])].map((v) => (
                <option key={v} value={v}>
                  {POLICY_LABEL[v] ?? v}
                </option>
              ))}
            </select>,
            "Desconhecido nunca vira saldo inventado: a regra só decide se vende.",
          )}
          {field(
            "set-ttl",
            "TTL da reserva (minutos)",
            <input
              id="set-ttl"
              className={input}
              inputMode="numeric"
              value={ttlMin}
              onChange={(e) => setTtlMin(e.target.value)}
              placeholder="Ex.: 15"
            />,
            "Reserva de checkout não confirmada expira e libera o disponível (1 min a 7 dias).",
          )}
          {field(
            "set-erp",
            "Fonte oficial do estoque físico",
            <select
              id="set-erp"
              className={input}
              value={erpSource}
              onChange={(e) => setErpSource(e.target.value)}
            >
              {[...new Set([erpSource, "nexapdv", "erp", "nexxa", "manual"])].map((v) => (
                <option key={v} value={v}>
                  {ERP_SOURCE_LABEL[v] ?? v}
                </option>
              ))}
            </select>,
            "Com ERP como fonte, a baixa conta uma vez só, por evento idempotente.",
          )}
        </div>
        <label className="flex items-center gap-2 text-sm" htmlFor="set-allow-local">
          <input
            id="set-allow-local"
            type="checkbox"
            checked={allowLocal}
            onChange={(e) => setAllowLocal(e.target.checked)}
          />
          Permitir ajustes manuais neste painel (com ERP como fonte, são exceção auditada que
          precisa refletir no ERP)
        </label>
        <div>
          <button type="button" className={btn} disabled={busy} onClick={submitSettings}>
            {settingsMutation.isPending ? "Salvando..." : "Salvar configuração"}
          </button>
        </div>
      </section>

      {/* Histórico */}
      <section className={`${card} space-y-3`} aria-labelledby="stock-movements">
        <h3 id="stock-movements" className="font-semibold">
          Histórico de movimentações
        </h3>
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-56 flex-1">
            {field(
              "mov-search",
              "Buscar no histórico",
              <input
                id="mov-search"
                className={input}
                value={movSearch}
                onChange={(e) => setMovSearch(e.target.value)}
                placeholder="Produto, motivo ou pedido"
              />,
            )}
          </div>
          {field(
            "mov-type",
            "Tipo",
            <select
              id="mov-type"
              className={input}
              value={movType}
              onChange={(e) => setMovType(e.target.value)}
            >
              <option value="">Todos os tipos</option>
              {[...new Set((movementsQuery.data ?? []).map((m) => m.type))].map((t) => (
                <option key={t} value={t}>
                  {MOVEMENT_LABEL[t] ?? t}
                </option>
              ))}
            </select>,
          )}
        </div>
        {movementsQuery.isLoading ? (
          <Loading label="Carregando movimentações..." />
        ) : movementsQuery.isError ? (
          <p role="alert" className="text-sm text-destructive">
            Histórico indisponível: {errText(movementsQuery.error)}
            {looksUnavailable(errText(movementsQuery.error)) &&
              " (provável migration da Fase 20 não aplicada)."}
          </p>
        ) : movements.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Nenhuma movimentação encontrada. Entradas, ajustes, reservas, baixas e devoluções
            aparecem aqui com motivo e responsável.
          </p>
        ) : (
          <div className="max-h-96 overflow-auto">
            <table className="w-full text-sm">
              <caption className="sr-only">Movimentações de estoque mais recentes</caption>
              <thead className="bg-muted text-left">
                <tr>
                  <th scope="col" className={th}>
                    Quando
                  </th>
                  <th scope="col" className={th}>
                    Produto
                  </th>
                  <th scope="col" className={th}>
                    Tipo
                  </th>
                  <th scope="col" className={th}>
                    Quantidade
                  </th>
                  <th scope="col" className={th}>
                    Motivo
                  </th>
                  <th scope="col" className={th}>
                    Origem/pedido
                  </th>
                  <th scope="col" className={th}>
                    Físico após
                  </th>
                </tr>
              </thead>
              <tbody>
                {movements.map((m) => (
                  <tr key={m.id} className="border-t border-border">
                    <td className={td}>{fmtDateTime(m.at)}</td>
                    <td className={td}>{m.productName}</td>
                    <td className={td}>{MOVEMENT_LABEL[m.type] ?? m.type}</td>
                    <td className={td}>
                      {m.quantity == null
                        ? "—"
                        : m.quantity > 0
                          ? `+${fmtQty(m.quantity)}`
                          : fmtQty(m.quantity)}
                    </td>
                    <td className={td}>{m.reason ?? "—"}</td>
                    <td className={td}>
                      {[m.actor, m.orderRef && `pedido ${m.orderRef}`]
                        .filter(Boolean)
                        .join(" · ") || "—"}
                    </td>
                    <td className={td}>{fmtQty(m.balanceAfter)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
