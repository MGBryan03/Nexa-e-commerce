import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Contrato Fases 26–29: migration 0038 aditiva/não aplicada, RPCs com
 * permissão, rascunho fora da vitrine e UI ligada aos módulos reais.
 */
const sql = readFileSync("drizzle/migrations/0038_fases26_29_painel_editor_precos.sql", "utf8");
const read = (path: string) => readFileSync(path, "utf8");

describe("Fases 26–29 — migration 0038", () => {
  it("é aditiva, idempotente e declara não aplicada", () => {
    expect(sql).toContain("NÃO aplicada por este pacote");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.admin_dashboard_preferences");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.storefront_editor_versions");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.product_price_history");
    expect(sql).not.toMatch(/DROP TABLE|TRUNCATE|DELETE FROM public\.(products|orders|stores)/);
  });

  it("permissões granulares e vitrine sem rascunho", () => {
    expect(sql).toContain("assert_fase24_permission('dashboard.view')");
    expect(sql).toContain("assert_fase24_permission('settings.edit')");
    expect(sql).toContain("assert_fase24_permission('products.view')");
    expect(sql).toContain("status = 'published'");
    expect(sql).toContain("status = 'scheduled' AND publish_at <= now()");
    expect(sql).toContain("GRANT EXECUTE ON FUNCTION public.storefront_published_config(uuid)");
  });

  it("histórico de preços por trigger em produto e variação", () => {
    expect(sql).toContain("AFTER UPDATE OF price, price_per_kg ON public.products");
    expect(sql).toContain("AFTER UPDATE OF price ON public.product_variants");
  });
});

describe("Fases 26–29 — UI ligada", () => {
  it("dashboard usa indicadores do proprietário com foco", () => {
    const dashboard = read("src/components/admin/DashboardPanel.tsx");
    expect(dashboard).toContain("OwnerDashboard");
    const owner = read("src/components/admin/OwnerDashboard.tsx");
    expect(owner).toContain("Personalizar indicadores");
    expect(owner).toContain("Meta do dia");
    expect(owner).toContain("Abertura da loja");
  });

  it("editor em Configurações, cadastro rápido em Produtos, BI comercial em Relatórios", () => {
    expect(read("src/components/admin/ConfigPanel.tsx")).toContain("StoreEditorPanel");
    expect(read("src/components/admin/ProductsPanel.tsx")).toContain("QuickProductPanel");
    expect(read("src/components/admin/BiPanel.tsx")).toContain("BiCommercialPanel");
  });

  it("vitrine consome config publicada com padrão Matos", () => {
    expect(read("src/lib/storefront-config.ts")).toContain("DEFAULT_STOREFRONT_CONFIG");
    expect(read("src/routes/index.tsx")).toContain("usePublishedStorefront");
    expect(read("src/components/Header.tsx")).toContain("storefront.announcement");
    expect(read("src/components/Footer.tsx")).toContain("storefront.footerText");
  });
});
