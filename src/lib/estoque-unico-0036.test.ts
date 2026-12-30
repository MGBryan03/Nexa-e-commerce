import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { bulkEditProductsSchema, parseOrThrow, storeSettingsSchema } from "./admin-schemas";
import { exportCSV, previewCSV } from "./product-csv";
import { parseStockCsv } from "./stock-core";
import type { ProductInput } from "./admin.functions";

const existing: ProductInput[] = [
  {
    id: "arroz-5kg",
    sku: "00123",
    ean: "0012345678905",
    name: "Arroz 5kg",
    brand: "Marca",
    category_slug: "mercearia",
    price: 20,
    old_price: null,
    unit: "pct",
    emoji: "🍚",
    image_url: null,
    stock: 8,
    active: true,
    featured: false,
    status: "active",
    sale_mode: "unit",
  },
];

describe("0036 — CSV de cadastro não sobrescreve saldo", () => {
  it("stock de existente é ignorado com aviso; saldo atual mantido", () => {
    const preview = previewCSV("id,price,stock\narroz-5kg,21,10", existing);
    expect(preview.errors).toEqual([]);
    expect(preview.products[0]!.stock).toBe(8);
    expect(preview.warnings.join(" ")).toMatch(/estoque de produto existente ignorado/);
  });

  it("célula stock vazia não zera saldo de existente", () => {
    const preview = previewCSV("id,price,stock\narroz-5kg,21,", existing);
    expect(preview.errors).toEqual([]);
    expect(preview.products[0]!.stock).toBe(8);
  });

  it("produto novo usa stock como estoque inicial, sem aviso", () => {
    const csv = [
      "id,name,brand,category_slug,price,unit,stock,status",
      "feijao-1kg,Feijão,Marca,mercearia,8.5,pct,12,active",
    ].join("\n");
    const preview = previewCSV(csv, existing);
    expect(preview.errors).toEqual([]);
    expect(preview.warnings).toEqual([]);
    expect(preview.products[0]!.stock).toBe(12);
    expect(preview.actions).toEqual(["Criar"]);
  });

  it("EAN com zero à esquerda sobrevive exportação e reimportação", () => {
    const exported = exportCSV(existing);
    // No arquivo CSV as aspas internas vão duplicadas: "=""0012..."""
    expect(exported).toContain('"=""0012345678905"""');
    expect(exported).toContain('"=""00123"""');
    const roundTrip = previewCSV(exported, existing);
    expect(roundTrip.errors).toEqual([]);
    expect(roundTrip.products[0]!.ean).toBe("0012345678905");
    expect(roundTrip.products[0]!.sku).toBe("00123");
    expect(roundTrip.products[0]!.stock).toBe(8);
  });

  it("CSV de contagem (distinto) aceita EAN protegido e resolve o produto", () => {
    const preview = parseStockCsv('ean,quantity,mode\n="0012345678905",8,set', {
      knownProducts: [{ id: "arroz-5kg", sku: "00123", ean: "0012345678905" }],
    });
    expect(preview.ok).toBe(true);
    expect(preview.rows[0]).toMatchObject({ product_id: "arroz-5kg", ean: "0012345678905" });
  });
});

describe("0036 — bulk e pausa", () => {
  it("bulk com stock é recusado com explicação (não aplicado nem ignorado)", () => {
    expect(() => parseOrThrow(bulkEditProductsSchema, { ids: ["1"], stock: 5 })).toThrow(
      /aba Estoque/,
    );
    expect(parseOrThrow(bulkEditProductsSchema, { ids: ["1"], status: "inactive" }).status).toBe(
      "inactive",
    );
  });

  it("store settings aceita pausa + mensagem e limita o tamanho", () => {
    const parsed = parseOrThrow(storeSettingsSchema, {
      slug: "mercado-matos",
      name: "Mercado Matos",
      orders_paused: true,
      orders_paused_message: "Voltamos já",
    });
    expect(parsed.orders_paused).toBe(true);
    expect(parsed.orders_paused_message).toBe("Voltamos já");
    expect(() =>
      parseOrThrow(storeSettingsSchema, {
        slug: "mercado-matos",
        name: "Mercado Matos",
        orders_paused_message: "x".repeat(301),
      }),
    ).toThrow(/muito longa/);
  });
});

describe("0036 — contrato da migration e do restore", () => {
  const sql = readFileSync("drizzle/migrations/0036_estoque_unico_pausa_loja.sql", "utf8");
  const restore = readFileSync("scripts/backup/restore.sh", "utf8");
  const admin = readFileSync("src/lib/admin.functions.ts", "utf8");
  const catalog = readFileSync("src/lib/catalog.functions.ts", "utf8");

  it("guard de cache com GUC do sync_stock_cache", () => {
    expect(sql).toContain("app.stock_cache_sync");
    expect(sql).toContain("guard_product_stock_cache");
    expect(sql).toContain("guard_variant_stock_cache");
    expect(sql).toContain("stock_direct_update_forbidden");
  });

  it("abertura, backfill sem inventar, pausa e contagem agregada", () => {
    expect(sql).toContain("opening:product:");
    expect(sql).toContain("opening:variant:");
    expect(sql).toContain("orders_paused");
    expect(sql).toContain("guard_orders_paused");
    expect(sql).toContain("catalog_category_counts(_store_id uuid)");
    expect(sql).toContain("stock_tracking = 'tracked'");
  });

  it("edição genérica remove stock no app (produto, variação, CSV, duplicar)", () => {
    expect(admin).toContain("productWithoutStock");
    expect(admin).toContain("variantWithoutStock");
    expect(admin).toContain("stock: null");
    expect(admin).not.toContain("patch.stock");
  });

  it("catálogo leve conta via RPC, sem limit(10000) truncado", () => {
    expect(catalog).toContain("catalog_category_counts");
    expect(catalog).not.toContain(".limit(10000)\n        .then(");
  });

  it("restore: manifesto obrigatório, sem supressão de falha, exit codes", () => {
    expect(restore).not.toContain("|| true");
    expect(restore).toContain("manifesto obrigatório ausente");
    expect(restore).toContain("--exit-on-error");
    expect(restore).toContain('fail "pg_restore FALHOU');
  });
});
