import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(p, "utf8");

describe("Fase 37 — contrato SEO/performance/acessibilidade", () => {
  it("root carrega catálogo leve, não até 5.000 produtos", () => {
    const root = read("src/routes/__root.tsx");
    expect(root).toContain("getCatalogLight()");
    expect(root).not.toContain("loader: () => getCatalog()");
    expect(root).toContain("Pular para o conteúdo");
    const fn = read("src/lib/catalog.functions.ts");
    expect(fn).toContain("HIGHLIGHT_LIMIT = 48");
    expect(fn).toContain("getProductsByIds");
    expect(fn).toContain("getProductBySlug");
  });

  it("carrinho só remove linha confirmada ausente", () => {
    const cart = read("src/lib/cart.tsx");
    expect(cart).toContain("ensureProductsByIds(lines.map");
    expect(cart).toContain("isKnownMissing(l.id)");
  });

  it("sitemap/robots dinâmicos com ETag e redirects no servidor", () => {
    const server = read("src/server.ts");
    expect(server).toContain('"/sitemap.xml"');
    expect(server).toContain('"/robots.txt"');
    expect(server).toContain("legacyRedirect");
    expect(server).toContain("if-none-match");
    expect(server).toContain("stale-while-revalidate");
  });

  it("rotas públicas e privadas com SEO coerente", () => {
    for (const f of [
      "admin",
      "carrinho",
      "conta",
      "favoritos",
      "listas",
      "meus-pedidos",
      "minha-despensa",
      "entregador",
      "reset-password",
    ]) {
      expect(read(`src/routes/${f}.tsx`), f).toContain("noindex: true");
    }
    for (const f of [
      "index",
      "sobre",
      "assistente",
      "ofertas",
      "categoria.$slug",
      "produto.$slug",
      "receitas.index",
      "receitas.$slug",
    ]) {
      expect(read(`src/routes/${f}.tsx`), f).toContain("seoHead");
    }
  });

  it("migration 0029 só índices + RPCs agregadas públicas", () => {
    const sql = read("drizzle/migrations/0029_fase37_seo_performance.sql");
    expect(sql).toContain("catalog_category_counts");
    expect(sql).toContain("catalog_facets");
    expect(sql).not.toMatch(/insert into|update public|delete from/i);
    expect(sql).not.toContain("product_costs");
  });

  it("acessibilidade: reduced motion, foco, tabelas e landmarks", () => {
    const css = read("src/styles.css");
    expect(css).toContain("prefers-reduced-motion");
    expect(css).toContain(":focus-visible");
    expect(css).toContain("#ff5252"); // vermelho dark AA
    expect(read("src/components/ui/table.tsx")).toContain('scope = "col"');
    expect(read("src/components/Breadcrumbs.tsx")).toContain('aria-label="Você está aqui"');
    expect(read("src/components/Breadcrumbs.tsx")).toContain("aria-current");
  });

  it("code-split: painéis admin e gaveta lazy", () => {
    expect(read("src/routes/admin.tsx")).toContain("lazyPanel");
    expect(read("src/routes/__root.tsx")).toContain('import("@/components/CartDrawer")');
  });
});
