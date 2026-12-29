/**
 * Exportação CSV compartilhada do admin (Fase 28).
 *
 * Formato pensado para Excel pt-BR: BOM UTF-8 (acentos), delimitador `;`
 * e decimal com vírgula. Células com `;`, aspas ou quebra de linha vão
 * entre aspas, com aspas internas duplicadas (RFC 4180). Strings que
 * começam com `=`, `+`, `-`, `@`, tab ou CR recebem prefixo `'` para
 * neutralizar injeção de fórmula em planilha (mesma regra de product-csv).
 */

export type CsvCell = string | number | boolean | Date | null | undefined;

/** Linha como objeto (chaves viram colunas) ou como array posicional. */
export type CsvRow = Record<string, CsvCell> | readonly CsvCell[];

export interface CsvColumn {
  key: string;
  label: string;
}

export interface CsvOptions {
  /** Colunas e ordem. Sem isto: união das chaves das linhas, na ordem vista. */
  columns?: readonly (string | CsvColumn)[];
  /** Padrão `;` (Excel pt-BR). Com `,` o decimal volta a ser ponto. */
  delimiter?: ";" | ",";
  /** Padrão `true`. Desligue só para consumo por outro sistema. */
  bom?: boolean;
}

const BOM = "\uFEFF";

function cellText(value: CsvCell, delimiter: string): string {
  if (value == null) return "";
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toISOString();
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "";
    const text = String(value);
    return delimiter === ";" ? text.replace(".", ",") : text;
  }
  if (typeof value === "boolean") return value ? "sim" : "não";
  // Neutraliza fórmula: só para string (número negativo continua número).
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

/** Escapa uma célula já convertida em texto para o delimitador dado. */
export function escapeCsvCell(value: CsvCell, delimiter: ";" | "," = ";"): string {
  const text = cellText(value, delimiter);
  const needsQuotes =
    text.includes(delimiter) ||
    text.includes('"') ||
    text.includes("\n") ||
    text.includes("\r") ||
    text !== text.trim();
  return needsQuotes ? `"${text.replaceAll('"', '""')}"` : text;
}

function resolveColumns(
  rows: readonly CsvRow[],
  columns: CsvOptions["columns"],
): CsvColumn[] | null {
  if (columns) {
    return columns.map((c) => (typeof c === "string" ? { key: c, label: c } : c));
  }
  const keys: string[] = [];
  for (const row of rows) {
    if (Array.isArray(row)) continue;
    for (const key of Object.keys(row)) {
      if (!keys.includes(key)) keys.push(key);
    }
  }
  // Só arrays posicionais e nenhuma coluna declarada: sem cabeçalho.
  return keys.length > 0 ? keys.map((key) => ({ key, label: key })) : null;
}

/**
 * Monta o CSV (com BOM por padrão). Linhas vazias com `columns` geram só o
 * cabeçalho; sem linhas e sem colunas, só o BOM — nunca lança.
 */
export function buildCsv(rows: readonly CsvRow[], options: CsvOptions = {}): string {
  const delimiter = options.delimiter ?? ";";
  const columns = resolveColumns(rows, options.columns);
  const lines: string[] = [];
  if (columns) {
    lines.push(columns.map((c) => escapeCsvCell(c.label, delimiter)).join(delimiter));
  }
  for (const row of rows) {
    const cells = Array.isArray(row)
      ? columns
        ? columns.map((_, i) => row[i])
        : row
      : (columns ?? []).map((c) => (row as Record<string, CsvCell>)[c.key]);
    lines.push(cells.map((cell) => escapeCsvCell(cell, delimiter)).join(delimiter));
  }
  return (options.bom === false ? "" : BOM) + lines.join("\r\n");
}

/**
 * Baixa `rows` como CSV. Acrescenta `.csv` se faltar e devolve o nome usado.
 * Fora do navegador (SSR/teste sem DOM) devolve `null` sem lançar.
 */
export function exportCsv(
  filename: string,
  rows: readonly CsvRow[],
  options: CsvOptions = {},
): string | null {
  if (typeof document === "undefined" || typeof URL.createObjectURL !== "function") {
    return null;
  }
  const name = filename.toLowerCase().endsWith(".csv") ? filename : `${filename}.csv`;
  const blob = new Blob([buildCsv(rows, options)], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  return name;
}
