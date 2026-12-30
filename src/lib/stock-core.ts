/**
 * Fase 20 — núcleo puro do módulo de estoque.
 *
 * Regras sem I/O (testáveis e reusáveis na UI): disponibilidade com
 * quantidade fracionada (venda por peso, ex.: 1,250 kg), estoque
 * desconhecido (null NUNCA vira zero nem chute), política de venda,
 * estoque mínimo, validade de lote, divergência de inventário, CSV de
 * ajuste (preview com erros/duplicidade) e exportação, rótulos de
 * movimentação e expiração de reserva.
 *
 * Quantidades têm no máximo 3 casas decimais (grama/ml); toda conta
 * arredonda para 3 casas para não vazar poeira de ponto flutuante
 * (0.1 + 0.2) para a tela nem para o banco.
 */

import { unwrapSpreadsheetText } from "@/lib/csv-text";

/** Mensagem honesta quando a migration 0011 ainda não foi aplicada. */
export const STOCK_MIGRATION_MESSAGE =
  "O módulo de estoque requer migration 0011 (ainda não aplicada neste ambiente).";

export const STOCK_QTY_DECIMALS = 3;
export const STOCK_QTY_MAX = 1_000_000;
export const MAX_STOCK_CSV_ROWS = 500;
export const DEFAULT_RESERVATION_TTL_SECONDS = 900; // 15 min
export const MIN_RESERVATION_TTL_SECONDS = 60;
export const MAX_RESERVATION_TTL_SECONDS = 86_400; // 24 h
export const DEFAULT_LOT_EXPIRY_WARN_DAYS = 30;

/** Quantidade conhecida ou desconhecida (null). Nunca inventar zero. */
export type StockQty = number | null;

/** Arredonda para 3 casas (grama/ml) e normaliza -0 para 0. */
export function roundStockQty(value: number): number {
  const rounded = Math.round(value * 1000) / 1000;
  return rounded === 0 ? 0 : rounded;
}

function known(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Disponível para venda = físico − reservado − bloqueado.
 * Físico desconhecido (null/undefined/NaN) ⇒ disponível desconhecido
 * (null), nunca zero. Reservado/bloqueado ausentes contam como 0
 * (são contadores do sistema, com default 0 no banco). Resultado
 * negativo é preservado: indica reserva maior que o físico (oversell)
 * e esconder isso com clamp apagaria o problema.
 */
export function availableQty(
  physical: number | null | undefined,
  reserved?: number | null,
  blocked?: number | null,
): StockQty {
  if (!known(physical)) return null;
  return roundStockQty(
    physical - (known(reserved) ? reserved : 0) - (known(blocked) ? blocked : 0),
  );
}

/**
 * Política de venda quando o saldo não confirma a quantidade pedida:
 * - "strict"/"block"/"unavailable": só vende com disponível conhecido
 *   ≥ pedido (desconhecido não vende);
 * - "confirm": desconhecido só vende com confirmação explícita
 *   (unknown_stock_confirmed, padrão da migration 0011);
 * - "allow_unknown"/"allow"/"warn": vende sem saldo conhecido, mas
 *   não vende acima de um disponível conhecido insuficiente;
 * - "allow_negative": vende mesmo acima do disponível (saldo pode
 *   ficar negativo; conferência posterior via inventário).
 */
export const STOCK_SELL_POLICIES = ["strict", "allow_unknown", "allow_negative"] as const;
export type StockSellPolicy = (typeof STOCK_SELL_POLICIES)[number];

/** Policy de estoque desconhecido gravada em stock_settings (0011). */
export const UNKNOWN_STOCK_POLICIES = ["unavailable", "confirm"] as const;
export type UnknownStockPolicy = (typeof UNKNOWN_STOCK_POLICIES)[number];

/** Valores aceitos de policy (banco + painel + core). */
export type StockPolicyInput = StockSellPolicy | UnknownStockPolicy | "allow" | "warn" | "block";

export const STOCK_SELL_POLICY_LABELS: Record<StockSellPolicy, string> = {
  strict: "Só vender com estoque confirmado",
  allow_unknown: "Vender sem estoque conhecido",
  allow_negative: "Permitir estoque negativo",
};

export const UNKNOWN_STOCK_POLICY_LABELS: Record<string, string> = {
  unavailable: "Bloquear venda até informar o estoque",
  confirm: "Vender estoque desconhecido só com confirmação",
  allow: "Permitir venda (estoque não controlado)",
  warn: "Permitir com aviso de disponibilidade a confirmar",
  block: "Bloquear venda até informar o estoque",
};

/**
 * Pode vender?
 * - `confirmed` número/null = disponível CONFIRMADO (null =
 *   desconhecido) e `requestedQty` é o pedido (padrão 1);
 * - `confirmed` booleano = confirmação explícita de estoque
 *   desconhecido (policy "confirm"): true vende, false só vende nas
 *   policies que liberam desconhecido sem confirmação.
 * Pedido inválido (≤ 0, NaN) nunca vende.
 */
export function canSell(
  policy: StockPolicyInput,
  confirmed: boolean | number | null | undefined,
  requestedQty = 1,
): boolean {
  if (!known(requestedQty) || requestedQty <= 0) return false;
  if (policy === "allow_negative") return true;
  const unknownAllowed = policy === "allow_unknown" || policy === "allow" || policy === "warn";
  if (typeof confirmed === "boolean") return confirmed || unknownAllowed;
  if (!known(confirmed)) return unknownAllowed;
  return roundStockQty(confirmed) >= roundStockQty(requestedQty);
}

/**
 * Estoque baixo: disponível conhecido ≤ mínimo conhecido.
 * Sem disponível ou sem mínimo não alerta (false) — alerta sem base
 * vira ruído e a equipe aprende a ignorar.
 */
export function isLowStock(
  available: number | null | undefined,
  minStock: number | null | undefined,
): boolean {
  if (!known(available) || !known(minStock)) return false;
  return roundStockQty(available) <= roundStockQty(minStock);
}

export type StockStatus = "unknown" | "out" | "low" | "ok";

export const STOCK_STATUS_LABELS: Record<StockStatus, string> = {
  unknown: "Estoque desconhecido",
  out: "Sem estoque",
  low: "Estoque baixo",
  ok: "Em estoque",
};

/** Situação resumida para badge/filtro da UI. */
export function stockStatus(
  available: number | null | undefined,
  minStock?: number | null,
): StockStatus {
  if (!known(available)) return "unknown";
  if (roundStockQty(available) <= 0) return "out";
  return isLowStock(available, minStock) ? "low" : "ok";
}

/** Formata quantidade em pt-BR sem zeros à direita: 1,25 / 10 / 0,5. */
export function formatStockQty(value: number | null | undefined): string {
  if (!known(value)) return "—";
  return roundStockQty(value).toLocaleString("pt-BR", {
    minimumFractionDigits: 0,
    maximumFractionDigits: STOCK_QTY_DECIMALS,
  });
}

// ---------------------------------------------------------------------------
// Lotes e validade
// ---------------------------------------------------------------------------

export type LotExpiryStatus = "expired" | "expiring_soon" | "ok" | "unknown";

export const LOT_EXPIRY_STATUS_LABELS: Record<LotExpiryStatus, string> = {
  expired: "Vencido",
  expiring_soon: "Vence em breve",
  ok: "Dentro da validade",
  unknown: "Sem validade informada",
};

function toDate(value: string | Date | null | undefined): Date | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Data só-dia (YYYY-MM-DD) vale até o fim daquele dia (UTC). */
function expiryInstant(value: string | Date): Date | null {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    const date = new Date(`${value.trim()}T23:59:59.999Z`);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  return toDate(value);
}

/** Dias (fracionados) até vencer; negativo = já venceu; null = sem validade. */
export function daysUntilExpiry(
  expiresAt: string | Date | null | undefined,
  now: Date = new Date(),
): number | null {
  if (expiresAt == null) return null;
  const expiry = expiryInstant(expiresAt);
  if (!expiry) return null;
  return (expiry.getTime() - now.getTime()) / 86_400_000;
}

/**
 * Situação da validade do lote. Vence hoje = "expiring_soon" (ainda
 * vendável hoje); vencido só depois do fim do dia da validade.
 */
export function lotExpiryStatus(
  expiresAt: string | Date | null | undefined,
  now: Date = new Date(),
  warnDays: number = DEFAULT_LOT_EXPIRY_WARN_DAYS,
): LotExpiryStatus {
  const days = daysUntilExpiry(expiresAt, now);
  if (days == null) return "unknown";
  if (days < 0) return "expired";
  return days <= warnDays ? "expiring_soon" : "ok";
}

// ---------------------------------------------------------------------------
// Divergência de inventário
// ---------------------------------------------------------------------------

export type DivergenceStatus = "ok" | "shortage" | "surplus" | "unknown";

export interface StockDivergence {
  expected: StockQty;
  counted: StockQty;
  /** contado − esperado; null se algum lado é desconhecido. */
  difference: StockQty;
  absDifference: StockQty;
  /** Diferença % sobre o esperado; null se esperado é 0/desconhecido. */
  percent: number | null;
  status: DivergenceStatus;
}

export const DIVERGENCE_STATUS_LABELS: Record<DivergenceStatus, string> = {
  ok: "Sem divergência",
  shortage: "Falta",
  surplus: "Sobra",
  unknown: "Sem base de comparação",
};

/** Divergência entre saldo esperado (sistema) e contagem física. */
export function stockDivergence(
  expected: number | null | undefined,
  counted: number | null | undefined,
): StockDivergence {
  const exp = known(expected) ? roundStockQty(expected) : null;
  const cnt = known(counted) ? roundStockQty(counted) : null;
  if (exp == null || cnt == null)
    return {
      expected: exp,
      counted: cnt,
      difference: null,
      absDifference: null,
      percent: null,
      status: "unknown",
    };
  const difference = roundStockQty(cnt - exp);
  return {
    expected: exp,
    counted: cnt,
    difference,
    absDifference: Math.abs(difference),
    percent: exp !== 0 ? Math.round((difference / Math.abs(exp)) * 10000) / 100 : null,
    status: difference === 0 ? "ok" : difference < 0 ? "shortage" : "surplus",
  };
}

/** Alias curto (nome usado no contrato da fase). */
export const divergence = stockDivergence;

// ---------------------------------------------------------------------------
// Movimentações
// ---------------------------------------------------------------------------

/** Tipos do ledger stock_movements (migration 0011). */
export const STOCK_MOVEMENT_TYPES = [
  "entry",
  "exit",
  "sale",
  "reservation",
  "release",
  "cancellation",
  "return",
  "loss",
  "expiry",
  "adjustment",
  "block",
  "unblock",
] as const;
export type StockMovementType = (typeof STOCK_MOVEMENT_TYPES)[number];

export const STOCK_MOVEMENT_LABELS: Record<string, string> = {
  entry: "Entrada",
  exit: "Saída",
  sale: "Venda",
  reservation: "Reserva",
  release: "Liberação de reserva",
  cancellation: "Cancelamento",
  return: "Devolução",
  loss: "Perda/quebra",
  expiry: "Vencimento",
  adjustment: "Ajuste manual",
  block: "Bloqueio",
  unblock: "Desbloqueio",
  // Aliases tolerados (origens/painel): rótulo nunca quebra a UI.
  initial: "Saldo inicial",
  purchase: "Entrada (compra)",
  reservation_release: "Liberação de reserva",
  inventory_count: "Inventário",
  inventory: "Inventário",
  transfer_in: "Transferência (entrada)",
  transfer_out: "Transferência (saída)",
  damage: "Avariada",
  manual_entry: "Entrada manual",
  manual_exit: "Saída manual",
  import: "Importação CSV",
};

/** Rótulo pt-BR do tipo de movimentação; tipo novo do banco não quebra a UI. */
export function movementLabel(type: string | null | undefined): string {
  if (!type) return "Movimentação";
  return (
    STOCK_MOVEMENT_LABELS[type] ?? type.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase())
  );
}

// ---------------------------------------------------------------------------
// Reserva (checkout) — expiração
// ---------------------------------------------------------------------------

/** TTL da reserva preso entre 1 min e 24 h; inválido cai no padrão. */
export function normalizeReservationTtl(ttlSeconds?: number | null): number {
  if (!known(ttlSeconds)) return DEFAULT_RESERVATION_TTL_SECONDS;
  return Math.min(
    MAX_RESERVATION_TTL_SECONDS,
    Math.max(MIN_RESERVATION_TTL_SECONDS, Math.round(ttlSeconds)),
  );
}

/** Instante em que a reserva expira (ISO), a partir da criação + TTL. */
export function reservationExpiresAt(
  createdAt: string | Date,
  ttlSeconds?: number | null,
): string | null {
  const start = toDate(createdAt);
  if (!start) return null;
  return new Date(start.getTime() + normalizeReservationTtl(ttlSeconds) * 1000).toISOString();
}

export function isReservationExpired(
  expiresAt: string | Date | null | undefined,
  now: Date = new Date(),
): boolean {
  const expiry = toDate(expiresAt);
  if (!expiry) return false; // sem expiração registrada: não presume vencida
  return expiry.getTime() <= now.getTime();
}

/** Segundos restantes da reserva (0 se vencida); null sem expiração. */
export function reservationRemainingSeconds(
  expiresAt: string | Date | null | undefined,
  now: Date = new Date(),
): number | null {
  const expiry = toDate(expiresAt);
  if (!expiry) return null;
  return Math.max(0, Math.floor((expiry.getTime() - now.getTime()) / 1000));
}

// ---------------------------------------------------------------------------
// CSV de ajuste de estoque (preview puro; o servidor reaplica as regras)
// ---------------------------------------------------------------------------

/**
 * Lê quantidade fracionada aceitando vírgula ou ponto decimal e milhar
 * pt-BR: "1,5" → 1.5 · "1.5" → 1.5 · "1.234,56" → 1234.56 ·
 * "-2,25" → -2.25. Vazio/inválido ⇒ null (nunca 0 chutado).
 */
export function parseStockQuantity(raw: string | number | null | undefined): StockQty {
  if (typeof raw === "number") return Number.isFinite(raw) ? roundStockQty(raw) : null;
  if (raw == null) return null;
  let text = raw.trim().replace(/\s+/g, "");
  if (!text) return null;
  if (text.includes(",") && text.includes(".")) {
    // Último separador é o decimal; o outro é milhar.
    if (text.lastIndexOf(",") > text.lastIndexOf("."))
      text = text.replace(/\./g, "").replace(",", ".");
    else text = text.replace(/,/g, "");
  } else if (text.includes(",")) {
    text = text.replace(",", ".");
  }
  if (!/^[+-]?\d+(\.\d+)?$/.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) ? roundStockQty(value) : null;
}

/** Modo da linha do CSV/ajuste: saldo absoluto ("set") ou variação ("delta"). */
export type StockAdjustMode = "set" | "delta";

export interface StockCsvRow {
  /** Linha no arquivo (1 = cabeçalho), para a mensagem de erro bater. */
  line: number;
  product_id: string | null;
  sku: string | null;
  ean: string | null;
  quantity: number;
  mode: StockAdjustMode;
  reason: string | null;
  lot_code: string | null;
  expires_at: string | null;
}

export interface StockCsvError {
  line: number;
  message: string;
}

export interface StockCsvPreview {
  rows: StockCsvRow[];
  errors: StockCsvError[];
  /** Linhas repetidas do mesmo produto (a 1ª fica; as demais são erro). */
  duplicates: { line: number; firstLine: number; key: string }[];
  totalRows: number;
  ok: boolean;
}

/** Produto conhecido p/ resolver sku/ean → product_id e pegar duplicidade cruzada. */
export interface StockCsvKnownProduct {
  id: string;
  sku?: string | null;
  ean?: string | null;
}

const CSV_HEADER_ALIASES: Record<string, string> = {
  product_id: "product_id",
  produto_id: "product_id",
  id: "product_id",
  codigo: "product_id",
  sku: "sku",
  ean: "ean",
  gtin: "ean",
  codigo_barras: "ean",
  quantity: "quantity",
  qty: "quantity",
  quantidade: "quantity",
  estoque: "quantity",
  saldo: "quantity",
  delta: "quantity",
  ajuste: "quantity",
  mode: "mode",
  modo: "mode",
  tipo: "mode",
  reason: "reason",
  motivo: "reason",
  lot_code: "lot_code",
  lote: "lot_code",
  expires_at: "expires_at",
  validade: "expires_at",
  name: "name",
  nome: "name",
  physical_qty: "physical_qty",
  reserved_qty: "reserved_qty",
  blocked_qty: "blocked_qty",
  available_qty: "available_qty",
  min_stock: "min_stock",
};

function normalizeHeader(raw: string): string {
  const key = raw
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return CSV_HEADER_ALIASES[key] ?? key;
}

/** RFC4180 enxuto: aspas, aspas duplicadas, delimitador ; ou , pelo cabeçalho. */
function readStockCsvRows(text: string): string[][] {
  const source = text.replace(/^\uFEFF/, "");
  const delimiter = source.split(/\r?\n/)[0]?.includes(";") ? ";" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let value = "";
  let quoted = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '"') {
      if (quoted && source[i + 1] === '"') {
        value += '"';
        i++;
      } else quoted = !quoted;
    } else if (c === delimiter && !quoted) {
      row.push(value);
      value = "";
    } else if ((c === "\n" || c === "\r") && !quoted) {
      if (c === "\r" && source[i + 1] === "\n") i++;
      row.push(value);
      if (row.some((v) => v.trim())) rows.push(row);
      row = [];
      value = "";
    } else value += c;
  }
  if (quoted) throw new Error("Aspas não fechadas no CSV.");
  row.push(value);
  if (row.some((v) => v.trim())) rows.push(row);
  return rows;
}

function parseAdjustMode(raw: string): StockAdjustMode | null {
  const key = raw
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  if (!key || ["set", "absoluto", "saldo", "contagem", "definir"].includes(key)) return "set";
  if (["delta", "ajuste", "variacao", "diferenca"].includes(key)) return "delta";
  return null;
}

/**
 * Preview do CSV de ajuste: identifica o produto por product_id, sku ou
 * ean (nessa ordem), quantidade fracionada com vírgula ou ponto, modo
 * set (saldo contado, padrão) ou delta (variação com sinal).
 * Erros e duplicidades vêm por linha; linha com erro não entra em rows.
 * Com `knownProducts`, resolve sku/ean para product_id, acusa produto
 * inexistente e duplicidade cruzada (mesmo produto por sku e por id).
 */
export function parseStockCsv(
  text: string,
  options?: { knownProducts?: readonly StockCsvKnownProduct[]; maxRows?: number },
): StockCsvPreview {
  const errors: StockCsvError[] = [];
  const rows: StockCsvRow[] = [];
  const duplicates: StockCsvPreview["duplicates"] = [];
  let table: string[][];
  try {
    table = readStockCsvRows(text ?? "");
  } catch (e) {
    return {
      rows,
      errors: [{ line: 1, message: e instanceof Error ? e.message : "CSV inválido." }],
      duplicates,
      totalRows: 0,
      ok: false,
    };
  }
  if (!table.length)
    return {
      rows,
      errors: [{ line: 1, message: "CSV vazio: inclua o cabeçalho e ao menos uma linha." }],
      duplicates,
      totalRows: 0,
      ok: false,
    };
  const header = (table[0] ?? []).map(normalizeHeader);
  const dataRows = table.slice(1);
  if (!header.includes("product_id") && !header.includes("sku") && !header.includes("ean"))
    errors.push({ line: 1, message: "Inclua uma coluna product_id, sku ou ean." });
  if (!header.includes("quantity"))
    errors.push({ line: 1, message: "Inclua a coluna quantity (quantidade)." });
  const duplicatedColumns = header.filter((h, i) => header.indexOf(h) !== i);
  if (duplicatedColumns.length)
    errors.push({
      line: 1,
      message: `Colunas duplicadas: ${[...new Set(duplicatedColumns)].join(", ")}.`,
    });
  const maxRows = options?.maxRows ?? MAX_STOCK_CSV_ROWS;
  if (dataRows.length > maxRows)
    errors.push({ line: 1, message: `Importe no máximo ${maxRows} linhas por arquivo.` });
  if (errors.length) return { rows, errors, duplicates, totalRows: dataRows.length, ok: false };

  const knownById = new Map<string, StockCsvKnownProduct>();
  const knownBySku = new Map<string, StockCsvKnownProduct>();
  const knownByEan = new Map<string, StockCsvKnownProduct>();
  for (const p of options?.knownProducts ?? []) {
    knownById.set(p.id, p);
    if (p.sku) knownBySku.set(p.sku.trim().toLowerCase(), p);
    if (p.ean) knownByEan.set(p.ean.trim(), p);
  }
  const hasKnown = (options?.knownProducts?.length ?? 0) > 0;
  const seen = new Map<string, number>();

  dataRows.forEach((values, index) => {
    const line = index + 2;
    if (values.length !== header.length) {
      errors.push({ line, message: `Linha ${line}: número incorreto de colunas.` });
      return;
    }
    const raw = Object.fromEntries(header.map((k, n) => [k, values[n]?.trim() ?? ""]));
    // Identificadores como texto: zero à esquerda do EAN/SKU preservado,
    // inclusive com a proteção de planilha `="0012..."`.
    const productId = raw["product_id"] ? unwrapSpreadsheetText(raw["product_id"]) : null;
    const sku = raw["sku"] ? unwrapSpreadsheetText(raw["sku"]) : null;
    const ean = raw["ean"] ? unwrapSpreadsheetText(raw["ean"]) : null;
    if (!productId && !sku && !ean) {
      errors.push({ line, message: `Linha ${line}: informe product_id, sku ou ean.` });
      return;
    }
    if (ean && !/^(?:\d{8}|\d{12}|\d{13}|\d{14})$/.test(ean)) {
      errors.push({ line, message: `Linha ${line}: EAN/GTIN deve ter 8, 12, 13 ou 14 dígitos.` });
      return;
    }
    const quantity = parseStockQuantity(raw["quantity"]);
    if (quantity == null || Math.abs(quantity) > STOCK_QTY_MAX) {
      errors.push({
        line,
        message: `Linha ${line}: quantidade inválida "${raw["quantity"] ?? ""}" (use ex.: 10, 1,5 ou -2,25).`,
      });
      return;
    }
    const mode = parseAdjustMode(raw["mode"] ?? "");
    if (!mode) {
      errors.push({ line, message: `Linha ${line}: modo inválido (use set ou delta).` });
      return;
    }
    if (mode === "set" && quantity < 0) {
      errors.push({ line, message: `Linha ${line}: saldo contado (set) não pode ser negativo.` });
      return;
    }
    if (mode === "delta" && quantity === 0) {
      errors.push({
        line,
        message: `Linha ${line}: ajuste (delta) igual a zero não movimenta estoque.`,
      });
      return;
    }
    const expiresAt = raw["expires_at"] || null;
    if (expiresAt && !/^\d{4}-\d{2}-\d{2}$/.test(expiresAt)) {
      errors.push({ line, message: `Linha ${line}: validade deve ser AAAA-MM-DD.` });
      return;
    }

    // Resolução contra o catálogo conhecido (quando fornecido).
    let resolvedId = productId;
    if (hasKnown) {
      const byId = productId ? knownById.get(productId) : undefined;
      const bySku = sku ? knownBySku.get(sku.toLowerCase()) : undefined;
      const byEan = ean ? knownByEan.get(ean) : undefined;
      const found = [byId, bySku, byEan].filter(Boolean) as StockCsvKnownProduct[];
      if (!found.length) {
        errors.push({
          line,
          message: `Linha ${line}: produto não encontrado (${productId ?? sku ?? ean}).`,
        });
        return;
      }
      if (new Set(found.map((p) => p.id)).size > 1) {
        errors.push({
          line,
          message: `Linha ${line}: product_id, sku e ean apontam para produtos diferentes.`,
        });
        return;
      }
      resolvedId = found[0]?.id ?? resolvedId;
    }

    const key = resolvedId ? `id:${resolvedId}` : sku ? `sku:${sku.toLowerCase()}` : `ean:${ean}`;
    const firstLine = seen.get(key);
    if (firstLine !== undefined) {
      duplicates.push({ line, firstLine, key });
      errors.push({
        line,
        message: `Linha ${line}: produto repetido (já aparece na linha ${firstLine}).`,
      });
      return;
    }
    seen.set(key, line);
    rows.push({
      line,
      product_id: resolvedId,
      sku,
      ean,
      quantity,
      mode,
      reason: raw["reason"] || null,
      lot_code: raw["lot_code"] || null,
      expires_at: expiresAt,
    });
  });

  return { rows, errors, duplicates, totalRows: dataRows.length, ok: errors.length === 0 };
}

export interface StockCsvExportRow {
  product_id: string;
  variant_id?: string | null;
  sku?: string | null;
  ean?: string | null;
  name?: string | null;
  physical_qty?: number | null;
  reserved_qty?: number | null;
  blocked_qty?: number | null;
  available_qty?: number | null;
  min_stock?: number | null;
  /** Aliases aceitos (painel): on_hand/reserved/blocked/available. */
  on_hand?: number | null;
  reserved?: number | null;
  blocked?: number | null;
  available?: number | null;
  unknown?: boolean;
}

function csvCell(value: string): string {
  return /[";\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function csvQty(value: number | null | undefined): string {
  if (!known(value)) return "";
  return String(roundStockQty(value)).replace(".", ",");
}

/**
 * Exporta saldos em CSV pt-BR (delimitador ;, decimal com vírgula).
 * A coluna quantity repete o saldo físico em modo set, então o arquivo
 * exportado pode ser conferido/contado e reimportado como ajuste.
 * Saldo desconhecido sai vazio — reimportar acusa a linha em vez de
 * zerar o estoque de quem ninguém contou.
 */
export function stockCsvExport(rows: readonly StockCsvExportRow[]): string {
  const header =
    "product_id;sku;ean;name;physical_qty;reserved_qty;blocked_qty;available_qty;min_stock;quantity;mode";
  const lines = rows.map((r) => {
    const physical = r.physical_qty ?? r.on_hand ?? null;
    const reserved = r.reserved_qty ?? r.reserved ?? null;
    const blocked = r.blocked_qty ?? r.blocked ?? null;
    return [
      csvCell(r.product_id),
      csvCell(r.sku ?? ""),
      csvCell(r.ean ?? ""),
      csvCell(r.name ?? ""),
      csvQty(physical),
      csvQty(reserved),
      csvQty(blocked),
      csvQty(r.available_qty ?? r.available ?? availableQty(physical, reserved, blocked)),
      csvQty(r.min_stock),
      csvQty(physical),
      "set",
    ].join(";");
  });
  return [header, ...lines].join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Resumo e erro de migration ausente
// ---------------------------------------------------------------------------

export interface StockSummary {
  total: number;
  ok: number;
  low: number;
  out: number;
  unknown: number;
  /** Soma do disponível conhecido (desconhecidos fora da soma). */
  totalAvailable: number;
}

export function summarizeStock(
  rows: readonly { available_qty?: number | null; min_stock?: number | null }[],
): StockSummary {
  const summary: StockSummary = {
    total: rows.length,
    ok: 0,
    low: 0,
    out: 0,
    unknown: 0,
    totalAvailable: 0,
  };
  for (const row of rows) {
    summary[stockStatus(row.available_qty, row.min_stock)]++;
    if (known(row.available_qty)) summary.totalAvailable += row.available_qty;
  }
  summary.totalAvailable = roundStockQty(summary.totalAvailable);
  return summary;
}

/**
 * O erro é "tabela/função da migration 0011 ainda não existe"?
 * Cobre Postgres (42P01 relação, 42883 função) e PostgREST
 * (PGRST202 função fora do schema cache, PGRST205 tabela idem).
 */
export function isMissingStockMigrationError(
  error:
    | {
        code?: string;
        message?: string;
      }
    | null
    | undefined,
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
