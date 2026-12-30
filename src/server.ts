import "./lib/error-capture";

import { consumeLastCapturedError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";
import { buildManifest, pwaThemeColor } from "./lib/pwa-core";
import { pwaIconPng } from "./lib/pwa-icon";
import { SITE_URL, STORE_COLORS, STORE_DESCRIPTION, STORE_NAME } from "./config/store";
import { contentEtag, legacyRedirect, robotsTxt, sitemapXml, type SitemapEntry } from "./lib/seo";
import { recipes } from "./data/recipes";
import { redactForLog, withSecurityHeaders } from "./lib/security-core";

type ServerEntry = {
  fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;
};

let serverEntryPromise: Promise<ServerEntry> | undefined;

async function getServerEntry(): Promise<ServerEntry> {
  if (!serverEntryPromise) {
    serverEntryPromise = import("@tanstack/react-start/server-entry").then(
      (m) => (m.default ?? m) as ServerEntry,
    );
  }
  return serverEntryPromise;
}

// h3 swallows in-handler throws into a normal 500 Response with body
// {"unhandled":true,"message":"HTTPError"} — try/catch alone never fires for those.
async function normalizeCatastrophicSsrResponse(response: Response): Promise<Response> {
  if (response.status < 500) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return response;

  const body = await response.clone().text();
  if (!isH3SwallowedErrorBody(body)) return response;

  console.error(
    redactForLog(consumeLastCapturedError() ?? new Error(`h3 swallowed SSR error: ${body}`)),
  );
  return new Response(renderErrorPage(), {
    status: 500,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function isH3SwallowedErrorBody(body: string): boolean {
  try {
    const payload = JSON.parse(body) as { unhandled?: unknown; message?: unknown };
    return payload.unhandled === true && payload.message === "HTTPError";
  } catch {
    return false;
  }
}

async function handleFetch(request: Request, env: unknown, ctx: unknown): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  // Fase 37: redirects legados (301) para as URLs canônicas.
  if (request.method === "GET" || request.method === "HEAD") {
    const target = legacyRedirect(path, url.searchParams);
    if (target && target !== path)
      return new Response(null, {
        status: 301,
        headers: { location: target, "cache-control": "public, max-age=86400" },
      });
  }
  // Fase 37: robots/sitemap dinâmicos. Origem = SITE_URL configurada ou a
  // origem real da requisição (nenhum domínio inventado). ETag + cache
  // público curto: conteúdo muda com preço/estoque, não é imutável.
  if (path === "/robots.txt" || path === "/sitemap.xml") {
    const origin = SITE_URL || url.origin;
    let body: string;
    let contentType: string;
    if (path === "/robots.txt") {
      body = robotsTxt(origin);
      contentType = "text/plain; charset=utf-8";
    } else {
      const { loadSitemapCatalogServer } = await import("./lib/catalog.functions");
      const catalog = await loadSitemapCatalogServer().catch((e) => {
        console.error("sitemap", redactForLog(e instanceof Error ? e.message : e));
        return { products: [], categories: [], hasOffers: false };
      });
      const entries: SitemapEntry[] = [
        { path: "/", changefreq: "daily", priority: "1.0" },
        ...(catalog.hasOffers ? [{ path: "/ofertas", changefreq: "daily", priority: "0.9" }] : []),
        { path: "/receitas", changefreq: "weekly", priority: "0.7" },
        { path: "/sobre", changefreq: "monthly", priority: "0.5" },
        { path: "/assistente", changefreq: "monthly", priority: "0.4" },
        ...catalog.categories.map((c) => ({
          path: `/categoria/${c.slug}`,
          changefreq: "daily",
          priority: "0.8",
        })),
        ...catalog.products.map((p) => ({
          path: `/produto/${p.slug}`,
          ...(p.updatedAt ? { lastmod: p.updatedAt } : {}),
          changefreq: "weekly",
          priority: "0.7",
        })),
        ...recipes.map((r) => ({
          path: `/receitas/${r.slug}`,
          changefreq: "monthly",
          priority: "0.6",
        })),
      ];
      body = sitemapXml(origin, entries);
      contentType = "application/xml; charset=utf-8";
    }
    const etag = await contentEtag(body);
    if (request.headers.get("if-none-match") === etag)
      return new Response(null, { status: 304, headers: { etag } });
    return new Response(request.method === "HEAD" ? null : body, {
      headers: {
        "content-type": contentType,
        "cache-control": "public, max-age=3600, stale-while-revalidate=86400",
        etag,
      },
    });
  }
  // Fase 35: manifest/ícones do Mercado Matos gerados da identidade da loja.
  if (path === "/manifest.webmanifest")
    return new Response(
      JSON.stringify(
        buildManifest({
          name: STORE_NAME,
          description: STORE_DESCRIPTION,
          themeColor: STORE_COLORS.primary,
        }),
      ),
      {
        headers: {
          "content-type": "application/manifest+json",
          "cache-control": "public, max-age=3600",
        },
      },
    );
  const icon = path.match(/^\/icons\/icon-(\d+)\.png$/);
  if (icon)
    return new Response(
      (await pwaIconPng(
        Number(icon[1]),
        pwaThemeColor(STORE_COLORS.primary),
        STORE_NAME,
      )) as BodyInit,
      {
        headers: {
          "content-type": "image/png",
          "cache-control": "public, max-age=604800, immutable",
        },
      },
    );
  try {
    const handler = await getServerEntry();
    const response = await handler.fetch(request, env, ctx);
    return await normalizeCatastrophicSsrResponse(response);
  } catch (error) {
    console.error(redactForLog(error instanceof Error ? error.message : error));
    return new Response(renderErrorPage(), {
      status: 500,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }
}

/**
 * Check leve de banco do /healthz: 1 leitura mínima (limit 1) com
 * timeout curto e cache breve por isolate (monitor não vira carga no
 * banco). Resposta só ok true/false — nenhum detalhe de erro vaza.
 */
let healthCache: { ok: boolean; at: number } | null = null;
const HEALTH_CACHE_MS = 10_000;
const HEALTH_TIMEOUT_MS = 1_500;

async function databaseOk(): Promise<boolean> {
  if (healthCache && Date.now() - healthCache.at < HEALTH_CACHE_MS) return healthCache.ok;
  let ok = false;
  try {
    const { publicDb } = await import("./lib/catalog.functions");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
    try {
      const { error } = await publicDb()
        .from("stores")
        .select("id")
        .limit(1)
        .abortSignal(controller.signal);
      ok = !error;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    ok = false;
  }
  healthCache = { ok, at: Date.now() };
  return ok;
}

export default {
  async fetch(request: Request, env: unknown, ctx: unknown) {
    // Fase 38: health sem dados sensíveis p/ monitoramento de disponibilidade.
    if (new URL(request.url).pathname === "/api/cron/recorrencia") {
      const { authenticateCronRequest } = await import("./integrations/supabase/cron-auth");
      const { handleCronRecorrencia } = await import("./lib/cron-recorrencia");
      const response = await handleCronRecorrencia(request, {
        authenticate: authenticateCronRequest,
        runDueSubscriptions: async () => {
          const { supabaseAdmin } = await import("./integrations/supabase/client.server");
          return (
            supabaseAdmin as unknown as {
              rpc: (fn: string) => Promise<{ data: unknown; error: unknown }>;
            }
          ).rpc("process_due_subscriptions");
        },
      });
      return withSecurityHeaders(response, request.url);
    }
    if (new URL(request.url).pathname === "/healthz") {
      const ok = await databaseOk();
      return withSecurityHeaders(
        new Response(JSON.stringify({ ok }), {
          status: ok ? 200 : 503,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        }),
        request.url,
      );
    }
    return withSecurityHeaders(await handleFetch(request, env, ctx), request.url);
  },
};
