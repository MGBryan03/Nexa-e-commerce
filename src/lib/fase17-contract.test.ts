import { describe, expect, it } from "vitest";
import type { Product } from "@/data/products";
import { productInputSchema } from "./admin-schemas";
import type { ProductInput } from "./admin.functions";
import { CSV_FIELDS, exportCSV, previewCSV, readCSV } from "./product-csv";
import {
  estimatedGrams,
  formatGrams,
  formatVariantsText,
  getSaleMode,
  getWeightConfig,
  maxWeightQty,
  minWeightQty,
  parseVariantsText,
  weightLineTotal,
  weightNotice,
} from "./product-sale";

/**
 * Fase 17 — contrato testável sem backend novo: só helpers puros que já
 * existem (CSV, schema do admin, venda por peso/variações). O que depende
 * da migration 0008 aplicada, de RLS cross-tenant ou do NexaPDV está no
 * checklist de docs/FASE17-NEXXA-WHITE-LABEL.md e
 * docs/SINCRONIZACAO-NEXAPDV.md, não aqui.
 */

const existing: ProductInput = {
  id: "arroz-5kg",
  name: "Arroz Tipo 1 5kg",
  brand: "Marca",
  category_slug: "mercearia",
  price: 24.9,
  old_price: null,
  unit: "pct",
  emoji: "",
  image_url: null,
  stock: 10,
  active: true,
  featured: false,
  sku: "SKU-ARROZ",
  ean: "7891234567890",
  status: "active",
};

const product = (o: Partial<Product> & Record<string, unknown>): Product =>
  ({
    id: "1",
    name: "Banana Prata",
    brand: "Hortifruti",
    price: 8,
    unit: "kg",
    category: "hortifruti",
    emoji: "🍌",
    stock: null,
    ...o,
  }) as Product;

describe("Fase 17 — CSV de catálogo", () => {
  it("não expõe custo nem campos internos de sync no CSV", () => {
    expect(CSV_FIELDS).toContain("sku");
    expect(CSV_FIELDS).toContain("ean");
    for (const forbidden of ["cost", "cost_price", "sync_version", "synced_at"]) {
      expect(CSV_FIELDS as readonly string[]).not.toContain(forbidden);
    }
  });

  it("lê BOM, delimitador ';', aspas com quebra de linha e aspas duplicadas", () => {
    const rows = readCSV('\uFEFFid;name\n1;"Arroz ""Tipo 1""\n5kg"');
    expect(rows).toEqual([
      ["id", "name"],
      ["1", 'Arroz "Tipo 1"\n5kg'],
    ]);
    expect(() => readCSV('id,name\n1,"sem fechar')).toThrow("Aspas não fechadas");
  });

  it("prévia cria por id, atualiza por sku e aceita decimal com vírgula", () => {
    const csv = [
      "id;sku;name;brand;category_slug;price;unit;ean;status",
      ";SKU-ARROZ;Arroz Tipo 1 5kg;Marca;mercearia;22,90;pct;7891234567890;active",
      "feijao-1kg;SKU-FEIJAO;Feijão Carioca 1kg;Marca;mercearia;8,50;pct;;inactive",
    ].join("\n");
    const preview = previewCSV(csv, [existing]);
    expect(preview.errors).toEqual([]);
    expect(preview.actions).toEqual(["Atualizar", "Criar"]);
    expect(preview.products[0]).toMatchObject({ id: "arroz-5kg", price: 22.9 });
    expect(preview.products[1]).toMatchObject({ id: "feijao-1kg", price: 8.5, active: false });
  });

  it("prévia recusa id×sku divergente, duplicado, EAN inválido e falta de chave", () => {
    const header = "id;sku;name;brand;category_slug;price;unit;ean;status";
    const row = (id: string, sku: string, ean = "") =>
      `${id};${sku};Produto Teste;Marca;mercearia;10;un;${ean};active`;
    expect(
      previewCSV([header, row("outro-id", "SKU-ARROZ")].join("\n"), [existing]).errors,
    ).toEqual(["Linha 2: ID não corresponde ao SKU."]);
    expect(
      previewCSV([header, row("a", "SKU-A"), row("a", "SKU-B")].join("\n"), []).errors[0],
    ).toContain("produto duplicado");
    expect(previewCSV([header, row("a", "SKU-A", "123456789")].join("\n"), []).errors[0]).toContain(
      "ean",
    );
    expect(previewCSV("name;price\nProduto;10", []).errors).toEqual(["Inclua a coluna id ou sku."]);
  });

  it("exportação neutraliza fórmula, leva BOM e reimporta sem efeito", () => {
    const exported = exportCSV([{ ...existing, name: "=2+2" }]);
    expect(exported.startsWith("\uFEFF")).toBe(true);
    expect(exported).toContain(`"'=2+2"`);
    const roundTrip = previewCSV(exportCSV([existing]), [existing]);
    expect(roundTrip.errors).toEqual([]);
    expect(roundTrip.actions).toEqual(["Atualizar"]);
    expect(roundTrip.products[0]).toMatchObject({ id: existing.id, sku: existing.sku });
  });
});

describe("Fase 17 — schema do produto (custo/sync fora da entrada comum)", () => {
  it("descarta custo e versão de sync; loja/externo só validados", () => {
    const parsed = productInputSchema.parse({
      ...existing,
      cost_price: 10,
      store_id: "00000000-0000-4000-8000-000000000001",
      external_id: "prod-123",
      sync_version: 99,
    });
    for (const forbidden of ["cost_price", "sync_version"]) {
      expect(parsed).not.toHaveProperty(forbidden);
    }
  });

  it("aceita sku/ean/status arquivado e no máximo 5 fotos https", () => {
    expect(productInputSchema.parse({ ...existing, status: "archived" }).status).toBe("archived");
    expect(() =>
      productInputSchema.parse({
        ...existing,
        images: Array.from({ length: 6 }, (_, i) => `https://exemplo.com/${i}.jpg`),
      }),
    ).toThrow("Máximo de 5 fotos.");
    expect(() => productInputSchema.parse({ ...existing, ean: "123456789" })).toThrow(/EAN/);
    expect(() => productInputSchema.parse({ ...existing, slug: "Slug Inválido" })).toThrow(/URL/);
  });
});

describe("Fase 17 — venda por peso (tolerância zero)", () => {
  it("produto sem modo de venda continua por unidade", () => {
    expect(getSaleMode(product({}))).toBe("unit");
    expect(getSaleMode(product({ saleMode: "weight" }))).toBe("weight");
    expect(getSaleMode(product({ sale_mode: "weight" }))).toBe("weight");
  });

  it("tolerância padrão é zero e o aviso diz que qualquer diferença é confirmada", () => {
    const cfg = getWeightConfig(product({ saleMode: "weight", pricePerKg: 8 }));
    expect(cfg.tolerancePercent).toBe(0);
    expect(weightNotice(cfg)).toContain("Sem tolerância");
    expect(weightNotice(cfg)).toContain("peso efetivamente separado");
  });

  it("estimativa usa incrementos, respeita mínimo/máximo e arredonda em centavos", () => {
    const cfg = getWeightConfig(
      product({
        saleMode: "weight",
        pricePerKg: 33.33,
        weightStepGrams: 100,
        minWeightGrams: 200,
        maxWeightGrams: 1000,
      }),
    );
    expect(minWeightQty(cfg)).toBe(2);
    expect(maxWeightQty(cfg)).toBe(10);
    expect(estimatedGrams(3, cfg)).toBe(300);
    expect(weightLineTotal(3, cfg)).toBe(10); // 0,3 kg × R$ 33,33 = R$ 9,999 → R$ 10,00
    expect(formatGrams(500)).toBe("500 g");
    expect(formatGrams(1500)).toBe("1,5 kg");
  });

  it("variações em texto: ida e volta, duplicada e preço inválido são erro", () => {
    const parsed = parseVariantsText(
      "500g | Pacote 500 g | 12,90 | 7 | SKU-500\n1kg | Pacote 1 kg",
    );
    expect(parsed.errors).toEqual([]);
    expect(parsed.variants[0]).toMatchObject({ id: "500g", price: 12.9, stock: 7, sku: "SKU-500" });
    expect(parseVariantsText(formatVariantsText(parsed.variants)).variants).toHaveLength(2);
    expect(parseVariantsText("a | Um\na | Outro").errors[0]).toContain("repetida");
    expect(parseVariantsText("a | Um | -1").errors[0]).toContain("preço inválido");
  });
});
