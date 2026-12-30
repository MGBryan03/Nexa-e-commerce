import { describe, expect, it } from "vitest";
import {
  breadcrumbJsonLd,
  isPrivatePath,
  legacyRedirect,
  metaDescription,
  productJsonLd,
  robotsTxt,
  seoHead,
  sitemapXml,
} from "@/lib/seo";
import type { Product } from "@/data/products";

const base: Product = {
  id: "1",
  name: "Arroz 5kg",
  brand: "Matos",
  price: 21.9,
  unit: "un",
  category: "mercearia",
  emoji: "🍚",
  slug: "arroz-5kg",
  stock: 3,
};

describe("seoHead", () => {
  it("canonical/OG/Twitter coerentes", () => {
    const h = seoHead({
      title: "Arroz | Mercado Matos",
      description: "Arroz branco 5kg",
      path: "/produto/arroz-5kg",
      type: "product",
    });
    expect(h.links).toEqual([
      { rel: "canonical", href: expect.stringContaining("/produto/arroz-5kg") },
    ]);
    expect(h.meta).toContainEqual({ property: "og:type", content: "product" });
    expect(h.meta.some((m) => "name" in m && m.name === "twitter:card")).toBe(true);
  });
  it("noindex sem canonical", () => {
    const h = seoHead({ title: "Conta", description: "x", noindex: true });
    expect(h.links).toEqual([]);
    expect(h.meta).toContainEqual({ name: "robots", content: "noindex, nofollow" });
  });
  it("descrição longa é aparada", () => {
    expect(metaDescription("palavra ".repeat(40), "fb").length).toBeLessThanOrEqual(161);
    expect(metaDescription(undefined, "fallback")).toBe("fallback");
  });
});

describe("structured data só com dado real", () => {
  it("produto com estoque: preço/moeda/InStock, sem rating", () => {
    const ld = productJsonLd(base, "Mercearia") as unknown as {
      offers: Record<string, string>;
      aggregateRating?: unknown;
      category?: string;
    };
    expect(ld.offers).toMatchObject({
      priceCurrency: "BRL",
      price: "21.90",
      availability: "https://schema.org/InStock",
    });
    expect(ld.aggregateRating).toBeUndefined();
    expect(ld.category).toBe("Mercearia");
  });
  it("esgotado OutOfStock; estoque desconhecido sem availability", () => {
    expect(
      (productJsonLd({ ...base, stock: 0 }).offers as { availability?: string }).availability,
    ).toContain("OutOfStock");
    expect(
      (productJsonLd({ ...base, stock: null }).offers as { availability?: string }).availability,
    ).toBeUndefined();
  });
  it("breadcrumb numerado", () => {
    const ld = breadcrumbJsonLd([{ name: "Início", path: "/" }, { name: "Arroz" }]);
    expect(ld.itemListElement.map((i) => i.position)).toEqual([1, 2]);
  });
});

describe("sitemap/robots", () => {
  it("sitemap exclui privados, dedupe, lastmod só válido, escapa XML", () => {
    const xml = sitemapXml("https://loja.exemplo", [
      { path: "/", priority: "1.0" },
      { path: "/produto/a&b", lastmod: "2026-12-01T10:00:00Z" },
      { path: "/produto/a&b" },
      { path: "/admin" },
      { path: "/produto/x", lastmod: "não-data" },
    ]);
    expect(xml).toContain("<loc>https://loja.exemplo/</loc>");
    expect(xml).toContain("a&amp;b");
    expect(xml.match(/a&amp;b/g)).toHaveLength(1);
    expect(xml).not.toContain("/admin");
    expect(xml).toContain("<lastmod>2026-12-01T10:00:00.000Z</lastmod>");
    expect(xml.match(/<lastmod>/g)).toHaveLength(1);
  });
  it("robots aponta sitemap e bloqueia privados", () => {
    const txt = robotsTxt("https://loja.exemplo/");
    expect(txt).toContain("Sitemap: https://loja.exemplo/sitemap.xml");
    for (const p of ["/admin", "/conta", "/carrinho", "/meus-pedidos"])
      expect(txt).toContain(`Disallow: ${p}`);
    expect(isPrivatePath("/admin/pedidos")).toBe(true);
    expect(isPrivatePath("/categoria/mercearia")).toBe(false);
  });
});

describe("redirects legados", () => {
  it("categoria via query vira rota; com outros filtros fica", () => {
    expect(legacyRedirect("/", new URLSearchParams("cat=mercearia"))).toBe("/categoria/mercearia");
    expect(legacyRedirect("/", new URLSearchParams("cat=mercearia&q=arroz"))).toBeNull();
    expect(legacyRedirect("/", new URLSearchParams("q=arroz"))).toBeNull();
  });
  it("plural/barra final/oferta", () => {
    expect(legacyRedirect("/produtos/arroz-5kg", new URLSearchParams())).toBe("/produto/arroz-5kg");
    expect(legacyRedirect("/produto/arroz-5kg/", new URLSearchParams())).toBe("/produto/arroz-5kg");
    expect(legacyRedirect("/categorias/bebidas", new URLSearchParams())).toBe("/categoria/bebidas");
    expect(legacyRedirect("/receita/bolo", new URLSearchParams())).toBe("/receitas/bolo");
    expect(legacyRedirect("/oferta", new URLSearchParams())).toBe("/ofertas");
    expect(legacyRedirect("/produto/arroz-5kg", new URLSearchParams())).toBeNull();
  });
});
