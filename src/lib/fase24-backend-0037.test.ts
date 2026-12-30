import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isAvailable, stockStateOf, type Product } from "@/data/products";
import { isVariantAvailable } from "./product-sale";
import { commercialStock, storeOperationOf } from "./catalog-map";
import { shouldReplaceCachedProduct } from "./catalog-cache";
import { previewCSV } from "./product-csv";
import {
  adminOrdersPageSchema,
  adminProductsPageSchema,
  parseOrThrow,
  storeOperationStateSchema,
} from "./admin-schemas";
import type { ProductInput } from "./admin.functions";

const baseProduct = (extra: Partial<Product>): Product => ({
  id: "p1",
  name: "Produto",
  brand: "Marca",
  price: 10,
  unit: "un",
  category: "mercearia",
  emoji: "🛒",
  ...extra,
});

describe("0037 — disponibilidade comercial (físico − reservado − bloqueado)", () => {
  it("10 físico / 3 reservado / 7 bloqueado: esgotado, não disponível", () => {
    // O servidor devolve available_qty=0; o cache físico (stock=10)
    // nunca pode ressuscitar o produto na vitrine.
    const mapped = commercialStock({
      stock: 10,
      available_qty: 0,
      stock_state: "out_of_stock",
    });
    expect(mapped.stock).toBe(0);
    expect(mapped.availableQty).toBe(0);
    const product = baseProduct(mapped);
    expect(stockStateOf(product)).toBe("out_of_stock");
    expect(isAvailable(product)).toBe(false);
  });

  it("disponível fracionado (peso) não vira esgotado pelo floor", () => {
    const product = baseProduct(
      commercialStock({ stock: 1, available_qty: "0.500", stock_state: "available" }),
    );
    expect(product.stock).toBe(0);
    expect(product.availableQty).toBe(0.5);
    expect(isAvailable(product)).toBe(true);
  });

  it("desconhecido ≠ indisponível: null, unknown, pode ir ao carrinho", () => {
    const product = baseProduct(
      commercialStock({ stock: 10, available_qty: null, stock_state: "unknown" }),
    );
    expect(product.stock).toBeNull();
    expect(product.availableQty).toBeNull();
    expect(stockStateOf(product)).toBe("unknown");
    expect(isAvailable(product)).toBe(true);
  });

  it("variação segue o mesmo estado comercial", () => {
    expect(
      isVariantAvailable({
        id: "v1",
        name: "1kg",
        stock: 10,
        availableQty: 0,
        stockState: "out_of_stock",
      }),
    ).toBe(false);
    expect(
      isVariantAvailable({
        id: "v1",
        name: "1kg",
        stock: null,
        availableQty: null,
        stockState: "unknown",
      }),
    ).toBe(true);
  });

  it("pré-0037 (sem campos comerciais) mantém o legado", () => {
    expect(commercialStock({ stock: 7 })).toEqual({ stock: 7 });
    expect(isAvailable(baseProduct({ stock: 0 }))).toBe(false);
    expect(isAvailable(baseProduct({ stock: null }))).toBe(true);
  });

  it("cache: carimbo de disponibilidade invalida registro antigo", () => {
    const old = {
      id: "p1",
      updatedAt: "2026-12-30T10:00:00.000Z",
      availabilityUpdatedAt: "2026-12-30T10:00:00.000Z",
    };
    const fresh = {
      id: "p1",
      updatedAt: "2026-12-30T10:00:00.000Z",
      availabilityUpdatedAt: "2026-12-30T11:00:00.000Z",
    };
    expect(shouldReplaceCachedProduct(old, fresh, 2000, 1000)).toBe(true);
    expect(shouldReplaceCachedProduct(fresh, old, 1000, 2000)).toBe(false);
  });
});

describe("0037 — CSV: colunas ignoradas e estoque descartado com aviso", () => {
  const existing: ProductInput[] = [
    {
      id: "arroz-5kg",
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

  it("coluna fora do contrato entra em ignoredColumns + warning", () => {
    const preview = previewCSV("id,price,coluna_legada\narroz-5kg,21,qualquer", existing);
    expect(preview.errors).toEqual([]);
    expect(preview.ignoredColumns).toEqual(["coluna_legada"]);
    expect(preview.warnings.join(" ")).toMatch(/Colunas ignoradas/);
  });

  it("estoque de existente é descartado com aviso (saldo mantido)", () => {
    const preview = previewCSV("id,price,stock\narroz-5kg,21,99", existing);
    expect(preview.products[0]!.stock).toBe(8);
    expect(preview.warnings.join(" ")).toMatch(/ignorado no CSV de cadastro/);
  });
});

describe("0037 — pausa da loja: estado efetivo", () => {
  const now = Date.parse("2026-12-30T15:00:00.000Z");
  it("restricted aceita pedidos (não é pausa)", () => {
    const op = storeOperationOf(
      { operation_state: "restricted", orders_paused_message: "Demora hoje" },
      now,
    );
    expect(op.operationState).toBe("restricted");
    expect(op.ordersPaused).toBeUndefined();
    expect(op.ordersPausedMessage).toBe("Demora hoje");
  });
  it("maintenance e temporarily_closed pausam", () => {
    for (const state of ["maintenance", "temporarily_closed"]) {
      const op = storeOperationOf({ operation_state: state }, now);
      expect(op.ordersPaused).toBe(true);
    }
  });
  it("reabertura automática vencida já conta como aberta", () => {
    const op = storeOperationOf(
      {
        operation_state: "temporarily_closed",
        orders_paused_message: "Voltamos já",
        pause_auto_reopen_at: "2026-12-30T14:00:00.000Z",
      },
      now,
    );
    expect(op.operationState).toBe("open");
    expect(op.ordersPaused).toBeUndefined();
    expect(op.ordersPausedMessage).toBeUndefined();
  });
  it("pré-0037 deriva do booleano da 0036", () => {
    expect(storeOperationOf({ orders_paused: true }, now).operationState).toBe(
      "temporarily_closed",
    );
    expect(storeOperationOf({}, now).operationState).toBeUndefined();
  });
  it("schema exige motivo/mensagem e reabertura futura", () => {
    const storeId = "11111111-1111-4111-8111-111111111111";
    expect(() =>
      parseOrThrow(storeOperationStateSchema, {
        storeId,
        state: "temporarily_closed",
      }),
    ).toThrow(/motivo|mensagem/);
    expect(() =>
      parseOrThrow(storeOperationStateSchema, {
        storeId,
        state: "maintenance",
        reason: "Manutenção",
        publicMessage: "Voltamos já",
        autoReopenAt: "2020-01-01T00:00:00.000Z",
      }),
    ).toThrow(/futuro/);
    expect(
      parseOrThrow(storeOperationStateSchema, {
        storeId,
        state: "restricted",
        reason: "Alto volume",
      }).state,
    ).toBe("restricted");
  });
});

describe("0037 — paginação administrativa (schemas)", () => {
  it("defaults página/tamanho/busca e teto de página", () => {
    const parsed = parseOrThrow(adminProductsPageSchema, {});
    expect(parsed).toMatchObject({ page: 1, pageSize: 50, q: "", sort: "name" });
    expect(() => parseOrThrow(adminProductsPageSchema, { pageSize: 5000 })).toThrow();
    expect(
      parseOrThrow(adminOrdersPageSchema, { exportAll: true, status: "confirmed" }).exportAll,
    ).toBe(true);
  });
});

describe("0037 — contrato da migration e do backend", () => {
  const sql = readFileSync(
    "drizzle/migrations/0037_fase24_disponibilidade_csv_pausa_admin_bi.sql",
    "utf8",
  );
  const admin = readFileSync("src/lib/admin.functions.ts", "utf8");
  const catalog = readFileSync("src/lib/catalog.functions.ts", "utf8");
  const search = readFileSync("src/lib/search.functions.ts", "utf8");

  it("disponibilidade, busca comercial e invalidação de cache", () => {
    expect(sql).toContain("product_commercial_availability");
    expect(sql).toContain("variant_commercial_availability");
    expect(sql).toContain("catalog_availability");
    expect(sql).toContain("admin_availability");
    expect(sql).toContain("am.stock_state <> 'out_of_stock'");
    expect(sql).toContain("inventory_balances_touch_product");
    expect(catalog).toContain("applyCommercialAvailability");
    expect(search).toContain("record_search_demand");
  });

  it("escala Fase 30: disponibilidade set-based e busca materializada", () => {
    // Sem função de disponibilidade por linha nas views/RPCs de leitura
    // (as da 0011 seguem mandando na escrita/compra).
    expect(sql).not.toContain("public.stock_available_qty(");
    expect(sql).not.toContain("public.stock_is_unknown(");
    expect(sql).not.toContain("public.stock_expired_lot_pending_qty(");
    // Normalização/tsvector materializados com trigger + backfill.
    expect(sql).toContain("product_search_index");
    expect(sql).toContain("sync_product_search_index");
    expect(sql).toContain("haystack_norm LIKE ALL");
    expect(sql).toContain("similarity(s.name_norm, par.q)");
    // Paginação estreita-primeiro, uma passagem, plano customizado.
    expect(sql).toContain("avail_matched AS MATERIALIZED");
    expect(sql).toContain("avail_filtered AS MATERIALIZED");
    expect(sql).toContain("plan_cache_mode = 'force_custom_plan'");
  });

  it("CSV é lote transacional único com histórico (sem insert+upsert)", () => {
    expect(sql).toContain("import_products_csv");
    expect(sql).toContain("product_import_batches");
    expect(admin).toContain('"import_products_csv"');
    expect(admin).not.toContain(".insert(newRows)");
    expect(admin).not.toContain("upsert(updateRows");
    expect(admin).toContain("listProductImportBatches");
  });

  it("pausa completa, paginação admin e demanda BI", () => {
    for (const name of [
      "set_store_operation_state",
      "store_operation_history",
      "reopen_expired_store_pauses",
      "admin_products_page",
      "admin_variants_page",
      "admin_orders_page",
      "search_demand_daily",
      "bi_search_demand",
    ])
      expect(sql).toContain(name);
    for (const name of [
      "listAdminProductsPage",
      "listAdminVariantsPage",
      "listAdminOrdersPage",
      "setStoreOperation",
      "listStoreOperationHistory",
    ])
      expect(admin).toContain(name);
  });
});
