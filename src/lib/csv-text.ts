/**
 * Desfaz a proteção de texto de planilha em identificadores:
 * `="0012345678905"` (exportação nossa) ou `'0012345678905` voltam ao
 * valor puro, com os zeros à esquerda intactos. EAN/SKU/id nunca são
 * convertidos para número nos CSVs de cadastro nem de contagem.
 */
export function unwrapSpreadsheetText(value: string): string {
  const v = value.trim();
  // `="0012..."` íntegro, ou `=0012...` quando o parser CSV já comeu
  // as aspas de um campo não citado.
  const wrapped = /^="((?:[^"]|"")*)"$/.exec(v) ?? /^=(\d+)$/.exec(v);
  if (wrapped) return (wrapped[1] ?? "").replaceAll('""', '"');
  return v.startsWith("'") ? v.slice(1) : v;
}
