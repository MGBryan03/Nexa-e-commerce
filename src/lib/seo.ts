/**
 * SEO puro (Fase 37) — meta/OG/Twitter, canonical, structured data,
 * sitemap, robots e redirects legados. Sem rede e sem dados inventados:
 * preço/estoque/moeda vêm do produto real; rating nunca é fabricado;
 * domínio só existe se `VITE_SITE_URL` estiver configurado (senão o
 * canonical é relativo e sitemap/robots usam a origem da requisição).
 */
import {
  STORE_CONTACT,
  STORE_DESCRIPTION,
  STORE_LOGO_URL,
  STORE_NAME,
  WHATSAPP_NUMBER,
  absoluteUrl,
} from "@/config/store";
import type { Product } from "@/data/products";

export const PRIVATE_PATHS = [
  "/admin",
  "/conta",
  "/carrinho",
  "/minha-despensa",
  "/favoritos",
  "/listas",
  "/lista/",
  "/meus-pedidos",
  "/entregador",
  "/reset-password",
] as const;

export const isPrivatePath = (path: string) =>
  PRIVATE_PATHS.some((p) => path === p || path.startsWith(p.endsWith("/") ? p : `${p}/`));

/** Descrição meta: texto real, aparado em ~160 caracteres sem cortar palavra. */
export function metaDescription(raw: string | undefined, fallback: string): string {
  const text = (raw?.trim() || fallback).replace(/\s+/g, " ");
  if (text.length <= 160) return text;
  const cut = text.slice(0, 157);
  return `${cut.slice(0, cut.lastIndexOf(" ") > 80 ? cut.lastIndexOf(" ") : 157).trim()}…`;
}

export type SeoInput = {
  title: string;
  description: string;
  /** Caminho canônico ("/produto/x"); omitir em páginas privadas. */
  path?: string;
  image?: string;
  type?: "website" | "product" | "article";
  noindex?: boolean;
};

/** Bloco `head` do TanStack Router: title/description/OG/Twitter/canonical. */
export function seoHead(input: SeoInput) {
  const description = metaDescription(input.description, STORE_DESCRIPTION);
  const url = input.path ? absoluteUrl(input.path) : undefined;
  const image = input.image || STORE_LOGO_URL || undefined;
  return {
    meta: [
      { title: input.title },
      { name: "description", content: description },
      ...(input.noindex ? [{ name: "robots", content: "noindex, nofollow" }] : []),
      { property: "og:title", content: input.title },
      { property: "og:description", content: description },
      { property: "og:type", content: input.type ?? "website" },
      { property: "og:site_name", content: STORE_NAME },
      { property: "og:locale", content: "pt_BR" },
      ...(url ? [{ property: "og:url", content: url }] : []),
      ...(image ? [{ property: "og:image", content: image }] : []),
      { name: "twitter:card", content: image ? "summary_large_image" : "summary" },
      { name: "twitter:title", content: input.title },
      { name: "twitter:description", content: description },
      ...(image ? [{ name: "twitter:image", content: image }] : []),
    ],
    links: url && !input.noindex ? [{ rel: "canonical", href: url }] : [],
  };
}

export const jsonLdScript = (data: Record<string, unknown>) => ({
  type: "application/ld+json",
  children: JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026"),
});

/** Organization + GroceryStore só com contato real configurado. */
export function storeJsonLd() {
  return {
    "@context": "https://schema.org",
    "@type": "GroceryStore",
    name: STORE_NAME,
    description: STORE_DESCRIPTION,
    ...(STORE_LOGO_URL ? { logo: STORE_LOGO_URL, image: STORE_LOGO_URL } : {}),
    ...(STORE_CONTACT.phone ? { telephone: STORE_CONTACT.phone } : {}),
    ...(STORE_CONTACT.email ? { email: STORE_CONTACT.email } : {}),
    ...(STORE_CONTACT.address
      ? { address: { "@type": "PostalAddress", streetAddress: STORE_CONTACT.address } }
      : {}),
    contactPoint: {
      "@type": "ContactPoint",
      telephone: `+${WHATSAPP_NUMBER}`,
      contactType: "customer service",
      availableLanguage: "Portuguese",
    },
  };
}

export type Crumb = { name: string; path?: string };

export function breadcrumbJsonLd(crumbs: Crumb[]) {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: crumbs.map((c, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: c.name,
      ...(c.path ? { item: absoluteUrl(c.path) } : {}),
    })),
  };
}

/**
 * Product/Offer com preço, moeda e disponibilidade reais.
 * Estoque desconhecido (null) = sem `availability` (não inventa InStock);
 * esgotado = OutOfStock. Sem aggregateRating (não há avaliação de produto).
 */
export function productJsonLd(p: Product, categoryName?: string) {
  const price = p.saleMode === "weight" && p.pricePerKg != null ? p.pricePerKg : p.price;
  const image = p.images?.[0] ?? p.imageUrl;
  return {
    "@context": "https://schema.org",
    "@type": "Product",
    name: p.name,
    ...(p.details?.short_description || p.details?.description
      ? { description: p.details.short_description ?? p.details.description }
      : {}),
    ...(image ? { image } : {}),
    ...(p.brand ? { brand: { "@type": "Brand", name: p.brand } } : {}),
    ...(categoryName ? { category: categoryName } : {}),
    ...(p.sku ? { sku: p.sku } : {}),
    ...(p.ean ? { gtin13: p.ean } : {}),
    offers: {
      "@type": "Offer",
      priceCurrency: "BRL",
      price: price.toFixed(2),
      ...(p.slug ? { url: absoluteUrl(`/produto/${p.slug}`) } : {}),
      ...(p.stock != null
        ? {
            availability:
              p.stock > 0 ? "https://schema.org/InStock" : "https://schema.org/OutOfStock",
          }
        : {}),
      seller: { "@type": "Organization", name: STORE_NAME },
    },
  };
}

export function recipeJsonLd(r: {
  name: string;
  description: string;
  category: string;
  minutes: number;
  servings: number;
  ingredients: string[];
  steps: string[];
}) {
  return {
    "@context": "https://schema.org",
    "@type": "Recipe",
    name: r.name,
    description: r.description,
    recipeCategory: r.category,
    totalTime: `PT${r.minutes}M`,
    recipeYield: `${r.servings} porções`,
    recipeIngredient: r.ingredients,
    recipeInstructions: r.steps.map((text) => ({ "@type": "HowToStep", text })),
    author: { "@type": "Organization", name: STORE_NAME },
  };
}

/** ItemList de categoria/ofertas (só nome+URL reais, sem preço agregado). */
export function itemListJsonLd(name: string, items: { name: string; path: string }[]) {
  return {
    "@context": "https://schema.org",
    "@type": "ItemList",
    name,
    numberOfItems: items.length,
    itemListElement: items.map((it, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: it.name,
      url: absoluteUrl(it.path),
    })),
  };
}

// --- Sitemap / robots -------------------------------------------------------

export type SitemapEntry = {
  path: string;
  lastmod?: string;
  changefreq?: string;
  priority?: string;
};

export const escapeXml = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

/** lastmod só quando é data real válida (ISO do banco). */
export const validLastmod = (v?: string | null): string | undefined => {
  if (!v) return undefined;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
};

export function sitemapXml(origin: string, entries: SitemapEntry[]): string {
  const base = origin.replace(/\/+$/, "");
  const seen = new Set<string>();
  const urls = entries
    .filter((e) => !isPrivatePath(e.path) && !seen.has(e.path) && seen.add(e.path))
    .map((e) => {
      const lastmod = validLastmod(e.lastmod);
      return [
        "  <url>",
        `    <loc>${escapeXml(`${base}${e.path}`)}</loc>`,
        ...(lastmod ? [`    <lastmod>${lastmod}</lastmod>`] : []),
        ...(e.changefreq ? [`    <changefreq>${e.changefreq}</changefreq>`] : []),
        ...(e.priority ? [`    <priority>${e.priority}</priority>`] : []),
        "  </url>",
      ].join("\n");
    });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`;
}

export function robotsTxt(origin: string): string {
  const base = origin.replace(/\/+$/, "");
  return [
    "User-agent: *",
    "Allow: /",
    ...PRIVATE_PATHS.map((p) => `Disallow: ${p}`),
    "",
    `Sitemap: ${base}/sitemap.xml`,
    "",
  ].join("\n");
}

/** ETag fraco a partir do conteúdo (cache seguro de sitemap/robots). */
export async function contentEtag(body: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `W/"${hex.slice(0, 32)}"`;
}

// --- Redirects legados ------------------------------------------------------

/**
 * Formas antigas -> canônicas (301 no servidor):
 * - `/?cat=<slug>` (categoria via query, forma pré-Fase 37) -> `/categoria/<slug>`
 *   só quando é o único filtro; com outros filtros a busca continua na home.
 * - `/produtos/<slug>` e `/produto/<slug>/` (barra final) -> `/produto/<slug>`
 * - `/categorias/<slug>` -> `/categoria/<slug>`; `/receita/<slug>` -> `/receitas/<slug>`
 * - `/oferta` -> `/ofertas`
 */
export function legacyRedirect(pathname: string, search: URLSearchParams): string | null {
  if (pathname === "/") {
    const cats = search.get("cat") ?? search.get("cats") ?? search.get("categoria");
    const keys = [...search.keys()];
    if (cats && keys.length === 1) {
      const first = cats
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)[0];
      if (first && /^[a-z0-9-]+$/i.test(first)) return `/categoria/${first.toLowerCase()}`;
    }
    return null;
  }
  const clean = pathname.replace(/\/+$/, "") || "/";
  if (clean !== pathname && /^\/(produto|categoria|receitas|ofertas|sobre)(\/|$)/.test(clean))
    return clean;
  const m = clean.match(/^\/(produtos|categorias|receita)\/([a-z0-9-]+)$/i);
  if (m) {
    const target =
      m[1]!.toLowerCase() === "produtos"
        ? "produto"
        : m[1]!.toLowerCase() === "categorias"
          ? "categoria"
          : "receitas";
    return `/${target}/${m[2]!.toLowerCase()}`;
  }
  if (clean === "/oferta") return "/ofertas";
  return null;
}
