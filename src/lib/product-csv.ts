import { productInputSchema } from "@/lib/admin-schemas";
import { unwrapSpreadsheetText } from "@/lib/csv-text";
import type { ProductInput } from "@/lib/admin.functions";

export { unwrapSpreadsheetText };

export const CSV_FIELDS = [
  "id",
  "sku",
  "name",
  "brand",
  "category_slug",
  "category_name",
  "price",
  "old_price",
  "unit",
  "stock",
  "status",
  "slug",
  "ean",
  "manufacturer",
  "short_description",
  "description",
  "net_content",
  "ingredients",
  "nutrition",
  "allergens",
  "origin",
  "storage_info",
  "notes",
  "store_id",
  "sale_mode",
  "price_per_kg",
  "min_increment_grams",
  "default_grams",
  "weight_tolerance_percent",
  "weight_value",
  "weight_unit",
  "volume_value",
  "volume_unit",
  "external_id",
  "external_source",
] as const;

/** Colunas numéricas do CSV (vazio = null; aceita vírgula decimal). */
const CSV_NUMBER_FIELDS = new Set<string>([
  "price",
  "old_price",
  "stock",
  "price_per_kg",
  "min_increment_grams",
  "default_grams",
  "weight_tolerance_percent",
  "weight_value",
  "volume_value",
]);

/** RFC4180: aceita campos entre aspas, aspas duplicadas e quebras de linha. */
export function readCSV(text: string): string[][] {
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

const IDENTIFIER_FIELDS = new Set(["id", "sku", "ean", "external_id"]);

/**
 * CSV de CADASTRO: cria/atualiza produto, mas nunca sobrescreve o
 * saldo de produto existente — estoque é único (inventory_balances) e
 * só muda por movimento. A coluna `stock` só vale como estoque
 * INICIAL de produto novo; em existente ela é ignorada com aviso
 * (contagem/ajuste é o CSV da aba Estoque, distinto deste).
 */
export function previewCSV(text: string, existing: ProductInput[]) {
  const errors: string[] = [];
  const warnings: string[] = [];
  const products: ProductInput[] = [];
  const actions: string[] = [];
  let rows: string[][];
  try {
    rows = readCSV(text);
  } catch (e) {
    return {
      errors: [e instanceof Error ? e.message : "CSV inválido."],
      warnings,
      products,
      actions,
      ignoredColumns: [] as string[],
    };
  }
  const header = rows.shift()?.map((v) => v.trim()) ?? [];
  // Colunas fora do contrato são ignoradas COM aviso (nunca em
  // silêncio): o lote transacional persiste a lista no histórico.
  const ignoredColumns = header.filter((h) => h && !(CSV_FIELDS as readonly string[]).includes(h));
  if (ignoredColumns.length)
    warnings.push(`Colunas ignoradas na importação: ${ignoredColumns.join(", ")}.`);
  if (!header.includes("id") && !header.includes("sku"))
    return {
      errors: ["Inclua a coluna id ou sku."],
      warnings,
      products,
      actions,
      ignoredColumns,
    };
  if (new Set(header).size !== header.length) errors.push("Colunas duplicadas.");
  if (rows.length > 500) errors.push("Importe no máximo 500 produtos por arquivo.");
  const seen = new Set<string>();
  const seenSKU = new Set<string>();
  rows.forEach((values, i) => {
    if (values.length !== header.length) {
      errors.push(`Linha ${i + 2}: número incorreto de colunas.`);
      return;
    }
    const raw = Object.fromEntries(
      header.map((k, n) => {
        const v = values[n]?.trim() ?? "";
        return [k, IDENTIFIER_FIELDS.has(k) ? unwrapSpreadsheetText(v) : v];
      }),
    );
    const byId = existing.find((p) => p.id === raw["id"]);
    const bySku = raw["sku"] ? existing.find((p) => p.sku === raw["sku"]) : undefined;
    if (byId && bySku && byId.id !== bySku.id) {
      errors.push(`Linha ${i + 2}: ID e SKU apontam para produtos diferentes.`);
      return;
    }
    const old = byId ?? bySku;
    const id = old?.id ?? raw["id"];
    if (!id) {
      errors.push(`Linha ${i + 2}: novo produto precisa de id.`);
      return;
    }
    if (old && raw["id"] && raw["id"] !== old.id) {
      errors.push(`Linha ${i + 2}: ID não corresponde ao SKU.`);
      return;
    }
    if (seen.has(id) || (raw["sku"] && seenSKU.has(raw["sku"]))) {
      errors.push(`Linha ${i + 2}: produto duplicado.`);
      return;
    }
    seen.add(id);
    if (raw["sku"]) seenSKU.add(raw["sku"]);
    const row: Record<string, unknown> = {
      ...old,
      id,
      active: true,
      featured: old?.featured ?? false,
      emoji: old?.emoji ?? "",
      image_url: old?.image_url ?? null,
      stock: old?.stock ?? null,
      old_price: old?.old_price ?? null,
    };
    for (const key of CSV_FIELDS) {
      if (!header.includes(key) || key === "id") continue;
      // Cadastro não mexe em saldo de existente (nem p/ zerar com célula
      // vazia): preserva o atual e avisa. Novo usa como estoque inicial.
      if (key === "stock" && old) {
        if ((raw[key] ?? "") !== "" && Number((raw[key] ?? "").replace(",", ".")) !== old.stock)
          warnings.push(
            `Linha ${i + 2}: estoque de produto existente ignorado no CSV de cadastro (saldo atual mantido; use contagem/ajuste na aba Estoque).`,
          );
        continue;
      }
      const v = raw[key] ?? "";
      row[key] = CSV_NUMBER_FIELDS.has(key)
        ? v === ""
          ? null
          : Number(v.replace(",", "."))
        : v || null;
    }
    // sale_mode vazio preserva o atual (ou 'unit' em produto novo).
    if (row["sale_mode"] == null) row["sale_mode"] = old?.sale_mode ?? "unit";
    if (row["status"] == null) row["status"] = old?.status ?? "inactive";
    row["active"] = row["status"] === "active";
    const parsed = productInputSchema.safeParse(row);
    if (!parsed.success)
      errors.push(
        `Linha ${i + 2}: ${parsed.error.issues.map((e) => `${e.path.join(".")}: ${e.message}`).join("; ")}`,
      );
    else {
      products.push(
        Object.fromEntries(
          Object.entries(parsed.data).filter(([, v]) => v !== undefined),
        ) as ProductInput,
      );
      actions.push(old ? "Atualizar" : "Criar");
    }
  });
  return { errors, warnings, products, actions, ignoredColumns };
}

/**
 * Neutraliza fórmulas para exportações abertas em planilhas.
 * Identificador só de dígitos com zero à esquerda (EAN/SKU/id) sai
 * como `="0012..."`: sem isso a planilha converte p/ número e come o
 * zero. A reimportação desfaz a proteção (unwrapSpreadsheetText).
 */
export function exportCSV(products: ProductInput[]): string {
  const cell = (v: unknown, field?: string) => {
    let s = v == null ? "" : String(v);
    if (field && IDENTIFIER_FIELDS.has(field) && /^0\d+$/.test(s))
      return `"=""${s.replaceAll('"', '""')}"""`;
    if (/^[=+@-]/.test(s)) s = `'${s}`;
    return `"${s.replaceAll('"', '""')}"`;
  };
  return (
    "\uFEFF" +
    [
      CSV_FIELDS.join(","),
      ...products.map((p) => CSV_FIELDS.map((k) => cell(p[k], k)).join(",")),
    ].join("\r\n")
  );
}
