import { escapeCsvCell, type CsvCell } from "@/lib/admin-export";
import {
  formatBrlCents,
  formatPercent,
  type BiBreakdownRow,
  type BiReport,
  type BiSummary,
} from "@/lib/bi-core";
import type { BiExportFormat } from "@/lib/bi-schemas";

/**
 * Fase 36 — exportação do BI (cliente, a partir do relatório já
 * autorizado por `getBiReport`/`reports.view`). Só agregados do
 * `BiReport` normalizado: nenhum campo de cliente existe aqui.
 *
 * - CSV: reusa o escape de `admin-export` (BOM, `;`, decimal com
 *   vírgula, aspas RFC 4180 e neutralização de fórmula `= + - @`).
 *   Um bloco por seção (título, cabeçalho, linhas, linha em branco).
 * - XLS: não há lib de planilha no repo e nenhuma dependência nova
 *   foi adicionada — é SpreadsheetML (XML do Excel 2003) com extensão
 *   `.xls`, uma aba por seção, números como número. NÃO é `.xlsx`
 *   (OOXML); o rótulo/nome diz `.xls` de propósito.
 * - PDF: PDF 1.4 mínimo gerado à mão (sem lib), texto em Helvetica/
 *   WinAnsi com escape de `( ) \`, resumo + rankings + fórmulas.
 *
 * Dinheiro nas planilhas vai em reais decimais (centavos/100) com
 * `(R$)` no cabeçalho; no PDF, formatado com `formatBrlCents`.
 * `null` (sem base/sem custo) vira célula vazia, nunca 0 inventado.
 */

export type { BiExportFormat };

type Cell = string | number | null;

export interface BiExportTable {
  title: string;
  columns: string[];
  rows: Cell[][];
}

const reais = (cents: number | null): number | null => (cents == null ? null : cents / 100);
const pct = (value: number | null): number | null => value;

function breakdownTable(title: string, rows: readonly BiBreakdownRow[]): BiExportTable {
  return {
    title,
    columns: [
      "Nome",
      "Pedidos",
      "Itens",
      "Quantidade",
      "Receita bruta (R$)",
      "Descontos (R$)",
      "Estornos (R$)",
      "Receita líquida (R$)",
      "Custo (R$)",
      "Lucro bruto (R$)",
      "Margem (%)",
      "Participação (%)",
    ],
    rows: rows.map((row) => [
      row.label,
      row.orders,
      row.items,
      row.quantity,
      reais(row.grossRevenueCents),
      reais(row.discountCents),
      reais(row.refundCents),
      reais(row.netRevenueCents),
      reais(row.costCents),
      reais(row.grossProfitCents),
      pct(row.marginPercent),
      pct(row.sharePercent),
    ]),
  };
}

function summaryRows(report: BiReport): Cell[][] {
  const s = report.summary;
  const p = report.previous;
  const c = report.comparison;
  const line = (label: string, current: Cell, previous: Cell, variation: number | null): Cell[] => [
    label,
    current,
    previous,
    variation,
  ];
  return [
    line("Pedidos", s.orders, p?.orders ?? null, c.ordersPercent),
    line("Itens", s.items, p?.items ?? null, null),
    line("Quantidade", s.quantity, p?.quantity ?? null, null),
    line(
      "Receita bruta (R$)",
      reais(s.grossRevenueCents),
      reais(p?.grossRevenueCents ?? null),
      c.grossRevenuePercent,
    ),
    line(
      "Descontos (R$)",
      reais(s.discountCents),
      reais(p?.discountCents ?? null),
      c.discountPercent,
    ),
    line("Estornos (R$)", reais(s.refundCents), reais(p?.refundCents ?? null), c.refundPercent),
    line(
      "Receita líquida (R$)",
      reais(s.netRevenueCents),
      reais(p?.netRevenueCents ?? null),
      c.netRevenuePercent,
    ),
    line(
      "Taxa de entrega (R$)",
      reais(s.deliveryFeeCents),
      reais(p?.deliveryFeeCents ?? null),
      null,
    ),
    line(
      "Ticket médio (R$)",
      reais(s.avgTicketCents),
      reais(p?.avgTicketCents ?? null),
      c.avgTicketPercent,
    ),
    line("Custo (R$)", reais(s.costCents), reais(p?.costCents ?? null), null),
    line("Lucro bruto (R$)", reais(s.grossProfitCents), reais(p?.grossProfitCents ?? null), null),
    line("Margem (%)", s.marginPercent, p?.marginPercent ?? null, c.marginPercentPoints),
    line(
      "Pedidos cancelados",
      s.cancelledOrders,
      p?.cancelledOrders ?? null,
      c.cancelledOrdersPercent,
    ),
    line(
      "Valor cancelado (R$)",
      reais(s.cancelledRevenueCents),
      reais(p?.cancelledRevenueCents ?? null),
      null,
    ),
  ];
}

/** Todas as seções do relatório como tabelas (base de CSV e XLS). */
export function buildBiTables(report: BiReport): BiExportTable[] {
  const { financial, stock, logistics, customers } = report;
  return [
    {
      title: "Resumo",
      columns: ["Indicador", "Período atual", "Período anterior", "Variação (%)"],
      rows: summaryRows(report),
    },
    breakdownTable("Produtos", report.byProduct),
    breakdownTable("Categorias", report.byCategory),
    breakdownTable("Departamentos", report.byDepartment),
    breakdownTable("Por hora", report.byHour),
    breakdownTable("Por dia da semana", report.byWeekday),
    breakdownTable("Por status", report.byStatus),
    breakdownTable("Por canal", report.byChannel),
    breakdownTable("Por região", report.byRegion),
    {
      title: "Financeiro",
      columns: ["Indicador", "Valor (R$)"],
      rows: [
        ["Disponível", financial.available ? "sim" : "não"],
        ["Recebido (R$)", reais(financial.receivedCents)],
        ["Pendente (R$)", reais(financial.pendingCents)],
        ["Estornado (R$)", reais(financial.refundedCents)],
        ["Descontos (R$)", reais(financial.discountCents)],
        ["Taxa de entrega (R$)", reais(financial.deliveryFeeCents)],
        ["Cancelado (R$)", reais(financial.cancelledCents)],
        ...financial.byPaymentMethod.map((row): Cell[] => [
          `Pagamento: ${row.label} (${row.orders} pedidos)`,
          reais(row.netCents),
        ]),
      ],
    },
    {
      title: "Estoque",
      columns: ["Indicador", "Valor"],
      rows: [
        ["Disponível", stock.available ? "sim" : "não"],
        ["Produtos", stock.products],
        ["Esgotados", stock.outOfStock],
        ["Estoque baixo", stock.lowStock],
        ["Estoque desconhecido", stock.unknownStock],
        ["Valor em estoque a venda (R$)", reais(stock.inventoryValueCents)],
        ["Valor em estoque a custo (R$)", reais(stock.costValueCents)],
        ["Sem giro (produtos)", stock.deadStockCount],
        ...stock.lowStockItems.map((row): Cell[] => [`Estoque baixo: ${row.label}`, row.stock]),
        ...stock.deadStockItems.map((row): Cell[] => [
          `Sem giro: ${row.label}`,
          row.daysWithoutSale,
        ]),
      ],
    },
    {
      title: "Logística",
      columns: ["Indicador", "Valor"],
      rows: [
        ["Entregas", logistics.deliveries],
        ["Entregues", logistics.delivered],
        ["Falhas", logistics.failed],
        ["Canceladas", logistics.cancelled],
        ["Pedidos para entrega", logistics.deliveryOrders],
        ["Pedidos para retirada", logistics.pickupOrders],
        ["Tempo médio de entrega (min)", logistics.avgDeliveryMinutes],
        ["No prazo (%)", logistics.onTimePercent],
        ["Taxa de entrega (R$)", reais(logistics.deliveryFeeCents)],
      ],
    },
    {
      title: "Clientes",
      columns: ["Indicador", "Valor"],
      rows: [
        ["Clientes distintos", customers.total],
        ["Novos", customers.newCustomers],
        ["Recorrentes", customers.returningCustomers],
        ["Taxa de recompra (%)", customers.repeatRatePercent],
        ["Pedidos por cliente", customers.avgOrdersPerCustomer],
        ["Ticket médio (R$)", reais(customers.avgTicketCents)],
      ],
    },
    {
      title: "Fórmulas",
      columns: ["Indicador", "Fórmula", "Observação"],
      rows: report.formulas.map((f) => [f.label, f.formula, f.description]),
    },
  ];
}

function periodLabel(report: BiReport): string {
  const { from, to, previousFrom, previousTo } = report.period;
  const base = `Período: ${from} a ${to}`;
  return previousFrom && previousTo ? `${base} (anterior: ${previousFrom} a ${previousTo})` : base;
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

/** CSV completo (BOM + blocos por seção), escape de `admin-export`. */
export function buildBiCsv(report: BiReport): string {
  const lines: string[] = [escapeCsvCell("Relatório BI"), escapeCsvCell(periodLabel(report)), ""];
  for (const table of buildBiTables(report)) {
    lines.push(escapeCsvCell(table.title));
    lines.push(table.columns.map((c) => escapeCsvCell(c)).join(";"));
    for (const row of table.rows) {
      lines.push(row.map((cell) => escapeCsvCell(cell as CsvCell)).join(";"));
    }
    lines.push("");
  }
  return `\uFEFF${lines.join("\r\n")}`;
}

// ---------------------------------------------------------------------------
// XLS (SpreadsheetML 2003 — não é XLSX)
// ---------------------------------------------------------------------------

/** Escape XML + neutralização de fórmula em texto (igual ao CSV). */
export function escapeSpreadsheetCell(value: Cell): string {
  if (value == null) return `<Cell><Data ss:Type="String"></Data></Cell>`;
  if (typeof value === "number") {
    return Number.isFinite(value)
      ? `<Cell><Data ss:Type="Number">${value}</Data></Cell>`
      : `<Cell><Data ss:Type="String"></Data></Cell>`;
  }
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  const escaped = safe
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
  return `<Cell><Data ss:Type="String">${escaped}</Data></Cell>`;
}

const sheetName = (title: string): string =>
  title
    .replace(/[[\]:*?/\\]/g, " ")
    .trim()
    .slice(0, 31) || "Relatório";

/** SpreadsheetML (Excel 2003 XML) — salvar/baixar como `.xls`. */
export function buildBiSpreadsheetMl(report: BiReport): string {
  const sheets = buildBiTables(report)
    .map((table) => {
      const header =
        table.title === "Resumo"
          ? [
              `<Row>${escapeSpreadsheetCell("Relatório BI")}</Row>`,
              `<Row>${escapeSpreadsheetCell(periodLabel(report))}</Row>`,
              `<Row></Row>`,
            ]
          : [];
      const rows = [
        ...header,
        `<Row>${table.columns.map((c) => escapeSpreadsheetCell(c)).join("")}</Row>`,
        ...table.rows.map(
          (row) => `<Row>${row.map((cell) => escapeSpreadsheetCell(cell)).join("")}</Row>`,
        ),
      ];
      return `<Worksheet ss:Name="${sheetName(table.title).replaceAll('"', "&quot;")}"><Table>${rows.join("")}</Table></Worksheet>`;
    })
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><?mso-application progid="Excel.Sheet"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">${sheets}</Workbook>`;
}

// ---------------------------------------------------------------------------
// PDF mínimo (manual, sem lib)
// ---------------------------------------------------------------------------

function summaryPdfLines(label: string, s: BiSummary): string[] {
  return [
    `${label}: ${s.orders} pedidos, ${s.items} itens, ticket médio ${formatBrlCents(s.avgTicketCents)}`,
    `  Receita bruta ${formatBrlCents(s.grossRevenueCents)}, descontos ${formatBrlCents(s.discountCents)}, estornos ${formatBrlCents(s.refundCents)}, líquida (total confirmado) ${formatBrlCents(s.netRevenueCents)}`,
    `  Custo ${formatBrlCents(s.costCents)} | lucro bruto ${formatBrlCents(s.grossProfitCents)} | margem ${formatPercent(s.marginPercent, "sem custo")}`,
    `  Cancelados: ${s.cancelledOrders} pedidos (${formatBrlCents(s.cancelledRevenueCents)}) | entrega ${formatBrlCents(s.deliveryFeeCents)}`,
  ];
}

const breakdownPdfLines = (
  title: string,
  rows: readonly BiBreakdownRow[],
  limit = 10,
): string[] => [
  title,
  ...(rows.length
    ? rows
        .slice(0, limit)
        .map(
          (row) =>
            `  ${row.label}: ${formatBrlCents(row.netRevenueCents)} (${row.orders} pedidos, margem ${formatPercent(row.marginPercent, "sem custo")})`,
        )
    : ["  Sem dados no período."]),
];

/** Linhas de texto do PDF (exportado para teste/conferência). */
export function biPdfLines(report: BiReport): string[] {
  const c = report.comparison;
  return [
    "Relatório BI",
    periodLabel(report),
    "",
    ...summaryPdfLines("Período atual", report.summary),
    ...(report.previous ? summaryPdfLines("Período anterior", report.previous) : []),
    `Variação: receita líquida ${formatPercent(c.netRevenuePercent)}, pedidos ${formatPercent(c.ordersPercent)}, ticket ${formatPercent(c.avgTicketPercent)}`,
    "",
    ...breakdownPdfLines("Produtos (top 10 por receita líquida)", report.byProduct),
    "",
    ...breakdownPdfLines("Categorias", report.byCategory),
    "",
    ...breakdownPdfLines("Departamentos", report.byDepartment),
    "",
    `Financeiro: recebido ${formatBrlCents(report.financial.receivedCents)}, pendente ${formatBrlCents(report.financial.pendingCents)}, estornado ${formatBrlCents(report.financial.refundedCents)}`,
    `Estoque: ${report.stock.products} produtos, ${report.stock.outOfStock} esgotados, ${report.stock.lowStock} em estoque baixo, valor a custo ${formatBrlCents(report.stock.costValueCents)}`,
    `Logística: ${report.logistics.delivered}/${report.logistics.deliveries} entregas, ${report.logistics.failed} falhas, no prazo ${formatPercent(report.logistics.onTimePercent)}`,
    `Clientes: ${report.customers.total} distintos, ${report.customers.newCustomers} novos, ${report.customers.returningCustomers} recorrentes, recompra ${formatPercent(report.customers.repeatRatePercent)}`,
    "",
    "Fórmulas",
    ...report.formulas.map(
      (f) => `  ${f.label}: ${f.formula}${f.description ? ` (${f.description})` : ""}`,
    ),
  ];
}

/** Escape de string literal PDF: `\`, `(`, `)` e quebras de linha. */
export function escapePdfText(text: string): string {
  return text
    .replaceAll("\\", "\\\\")
    .replaceAll("(", "\\(")
    .replaceAll(")", "\\)")
    .replaceAll("\r", " ")
    .replaceAll("\n", " ");
}

function wrapLine(line: string, max = 108): string[] {
  if (line.length <= max) return [line];
  const indent = line.startsWith("  ") ? "    " : "";
  const words = line.trim().split(/\s+/);
  const out: string[] = [];
  let current = line.startsWith("  ") ? "  " : "";
  for (const word of words) {
    if (current.trim() && current.length + 1 + word.length > max) {
      out.push(current);
      current = indent + word;
    } else {
      current = current.trim() ? `${current} ${word}` : current + word;
    }
  }
  if (current.trim()) out.push(current);
  return out;
}

/** WinAnsi/Latin-1: troca o que a fonte base não tem, resto vira `?`. */
function toPdfBytes(text: string): Uint8Array {
  const normalized = text
    .replaceAll("—", "-")
    .replaceAll("–", "-")
    .replaceAll("•", "-")
    .replaceAll("×", "x")
    .replaceAll("≥", ">=")
    .replaceAll("≤", "<=")
    .replaceAll("\u00A0", " ");
  const bytes = new Uint8Array(normalized.length);
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    bytes[i] = code <= 255 ? code : 63; // '?'
  }
  return bytes;
}

/** PDF 1.4 válido (A4, Helvetica), gerado à mão — sem dependência. */
export function buildBiPdf(report: BiReport): Uint8Array {
  const lines = biPdfLines(report).flatMap((line) => wrapLine(line));
  const linesPerPage = 54;
  const pages: string[][] = [];
  for (let i = 0; i < lines.length; i += linesPerPage) {
    pages.push(lines.slice(i, i + linesPerPage));
  }
  if (!pages.length) pages.push(["Relatório BI"]);

  // Objetos: 1 catálogo, 2 páginas, 3 fonte, depois página+conteúdo.
  const objects: string[] = [];
  const pageIds = pages.map((_, i) => 4 + i * 2);
  objects[1] = `<< /Type /Catalog /Pages 2 0 R >>`;
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  objects[3] = `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>`;
  pages.forEach((pageLines, i) => {
    const pageId = pageIds[i] as number;
    const contentId = pageId + 1;
    const stream = [
      "BT /F1 10 Tf 40 802 Td 13 TL",
      ...pageLines.map((line, index) =>
        index === 0 ? `(${escapePdfText(line)}) Tj` : `T* (${escapePdfText(line)}) Tj`,
      ),
      "ET",
    ].join("\n");
    objects[pageId] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`;
    objects[contentId] = `<< /Length ${toPdfBytes(stream).length} >>\nstream\n${stream}\nendstream`;
  });

  const chunks: Uint8Array[] = [];
  const offsets: number[] = [];
  let length = 0;
  const push = (text: string) => {
    const bytes = toPdfBytes(text);
    chunks.push(bytes);
    length += bytes.length;
  };
  push("%PDF-1.4\n");
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = length;
    push(`${id} 0 obj\n${objects[id] ?? ""}\nendobj\n`);
  }
  const xrefStart = length;
  const count = objects.length;
  push(`xref\n0 ${count}\n0000000000 65535 f \n`);
  for (let id = 1; id < count; id++) {
    push(`${String(offsets[id] ?? 0).padStart(10, "0")} 00000 n \n`);
  }
  push(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`);

  const pdf = new Uint8Array(length);
  let position = 0;
  for (const chunk of chunks) {
    pdf.set(chunk, position);
    position += chunk.length;
  }
  return pdf;
}

// ---------------------------------------------------------------------------
// Download (navegador; fora dele devolve null sem lançar)
// ---------------------------------------------------------------------------

export function biExportFilename(report: BiReport, format: BiExportFormat): string {
  const safe = (value: string) => value.replace(/[^a-zA-Z0-9-]/g, "") || "periodo";
  return `bi-relatorio-${safe(report.period.from)}-a-${safe(report.period.to)}.${format}`;
}

function download(filename: string, blob: Blob): string | null {
  if (typeof document === "undefined" || typeof URL.createObjectURL !== "function") {
    return null;
  }
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  return filename;
}

export function exportBiCsv(report: BiReport, filename?: string): string | null {
  const name = filename ?? biExportFilename(report, "csv");
  return download(name, new Blob([buildBiCsv(report)], { type: "text/csv;charset=utf-8" }));
}

/** Baixa o SpreadsheetML como `.xls` (não é `.xlsx`). */
export function exportBiXls(report: BiReport, filename?: string): string | null {
  const name = filename ?? biExportFilename(report, "xls");
  return download(
    name,
    new Blob([buildBiSpreadsheetMl(report)], {
      type: "application/vnd.ms-excel;charset=utf-8",
    }),
  );
}

export function exportBiPdf(report: BiReport, filename?: string): string | null {
  const name = filename ?? biExportFilename(report, "pdf");
  return download(name, new Blob([buildBiPdf(report) as BlobPart], { type: "application/pdf" }));
}

export function exportBiReport(
  report: BiReport,
  format: BiExportFormat,
  filename?: string,
): string | null {
  if (format === "csv") return exportBiCsv(report, filename);
  if (format === "xls") return exportBiXls(report, filename);
  return exportBiPdf(report, filename);
}
