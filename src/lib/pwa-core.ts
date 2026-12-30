/**
 * Fase 35 — núcleo puro da PWA (contrato docs/FASE35-PWA.md).
 * Sem DOM/rede: manifest do Mercado Matos, política de cache do service worker
 * (espelhada em public/sw.js), instruções de instalação, estado offline e
 * push. Regra central: NUNCA cachear resposta autenticada/financeira/
 * endereço/pedido/admin — só estáticos, fontes, ícones, imagens públicas e
 * navegação pública (network-first, servida velha só offline e rotulada).
 */
export const PWA_CACHE_VERSION = "nexxa-pwa-v2";
export const PWA_LAST_ONLINE_KEY = "nexxa-pwa-last-online";
export const PWA_INSTALL_DISMISSED_KEY = "nexxa-pwa-install-dismissed-at";
export const PWA_INSTALL_SNOOZE_MS = 14 * 24 * 3600_000;

export interface PwaBrand {
  name: string;
  shortName?: string;
  description: string;
  themeColor: string;
  backgroundColor?: string;
  slug?: string;
}
const HEX = /^#[0-9a-fA-F]{6}$/;
export const pwaThemeColor = (c: string) =>
  HEX.test(c.trim()) ? c.trim().toLowerCase() : "#e00202";
export function buildManifest(b: PwaBrand) {
  const short = (b.shortName || b.name).slice(0, 12);
  const icon = (s: number, purpose: string) => ({
    src: `/icons/icon-${s}.png`,
    sizes: `${s}x${s}`,
    type: "image/png",
    purpose,
  });
  return {
    name: b.name,
    short_name: short,
    description: b.description,
    lang: "pt-BR",
    id: "/",
    start_url: "/?origem=pwa",
    scope: "/",
    display: "standalone",
    orientation: "portrait-primary",
    theme_color: pwaThemeColor(b.themeColor),
    background_color: pwaThemeColor(b.backgroundColor || "#ffffff"),
    categories: ["shopping", "food"],
    icons: [
      icon(96, "any"),
      icon(144, "any"),
      icon(192, "any"),
      icon(384, "any"),
      icon(512, "any"),
      icon(512, "maskable"),
    ],
    shortcuts: [
      { name: "Minhas listas", url: "/listas", icons: [icon(96, "any")] },
      { name: "Favoritos", url: "/favoritos", icons: [icon(96, "any")] },
      { name: "Meus pedidos", url: "/meus-pedidos", icons: [icon(96, "any")] },
    ],
  };
}
export type CacheStrategy =
  "network-only" | "cache-first" | "stale-while-revalidate" | "network-first";
const PRIVATE_PATH =
  /^\/(?:admin|conta|carrinho|meus-pedidos|favoritos|listas|minha-despensa|entregador|reset-password|_serverFn|api)(?:\/|$)|^\/lista\//;
const STATIC_EXT = /\.(?:js|css|woff2?|ttf|otf|png|jpe?g|webp|avif|gif|svg|ico)$/i;
export function cacheStrategy(input: {
  url: string;
  method?: string;
  mode?: string;
  origin: string;
  hasAuthorization?: boolean;
}): CacheStrategy {
  if ((input.method ?? "GET") !== "GET" || input.hasAuthorization) return "network-only";
  let u: URL;
  try {
    u = new URL(input.url, input.origin);
  } catch {
    return "network-only";
  }
  if (u.origin !== input.origin) {
    // Imagem pública de outro domínio (foto do produto): SWR sem credencial.
    return /\.(?:png|jpe?g|webp|avif|gif)$/i.test(u.pathname)
      ? "stale-while-revalidate"
      : "network-only";
  }
  if (PRIVATE_PATH.test(u.pathname) || u.searchParams.has("token")) return "network-only";
  if (input.mode === "navigate") return "network-first";
  if (STATIC_EXT.test(u.pathname))
    return u.pathname.startsWith("/assets/") ? "cache-first" : "stale-while-revalidate";
  if (u.pathname === "/manifest.webmanifest" || u.pathname === "/offline.html")
    return "stale-while-revalidate";
  return "network-only";
}
/** Checkout/pagamento nunca offline: sem rede, nada é confirmado. */
export const canCheckoutOffline = () => false;
export function installInstructions(ua: string): { platform: string; steps: string[] } {
  const s = ua.toLowerCase();
  if (/iphone|ipad|ipod/.test(s))
    return {
      platform: "iOS (Safari)",
      steps: [
        "Toque em Compartilhar (quadrado com seta).",
        "Toque em “Adicionar à Tela de Início”.",
        "Confirme em “Adicionar”.",
      ],
    };
  if (/android/.test(s))
    return {
      platform: "Android (Chrome)",
      steps: [
        "Toque no menu ⋮ do navegador.",
        "Toque em “Instalar app” ou “Adicionar à tela inicial”.",
        "Confirme a instalação.",
      ],
    };
  return {
    platform: "Computador (Chrome/Edge)",
    steps: [
      "Clique no ícone de instalar na barra de endereço.",
      "Ou abra o menu do navegador e escolha “Instalar”.",
      "Confirme a instalação.",
    ],
  };
}
export const isStandalone = (displayModeStandalone: boolean, iosStandalone?: boolean) =>
  displayModeStandalone || iosStandalone === true;
export function shouldShowInstall(opts: {
  standalone: boolean;
  dismissedAt: number | null;
  now: number;
}) {
  if (opts.standalone) return false;
  return !opts.dismissedAt || opts.now - opts.dismissedAt >= PWA_INSTALL_SNOOZE_MS;
}
export function staleLabel(lastOnlineIso: string | null, now: Date): string {
  if (!lastOnlineIso) return "Sem conexão. Preços e estoque podem estar desatualizados.";
  const d = new Date(lastOnlineIso);
  if (Number.isNaN(d.getTime())) return staleLabel(null, now);
  const min = Math.max(0, Math.round((now.getTime() - d.getTime()) / 60000));
  const when =
    min < 1 ? "agora há pouco" : min < 60 ? `há ${min} min` : `em ${d.toLocaleString("pt-BR")}`;
  return `Sem conexão — mostrando o que foi carregado ${when}. Preços e estoque podem ter mudado; confirme online antes de comprar.`;
}
export type PushSupport = "unsupported" | "disabled-no-vapid" | "ready";
export function pushSupport(opts: {
  hasServiceWorker: boolean;
  hasPushManager: boolean;
  hasNotification: boolean;
  vapidPublicKey?: string | null;
}): PushSupport {
  if (!opts.hasServiceWorker || !opts.hasPushManager || !opts.hasNotification) return "unsupported";
  return opts.vapidPublicKey?.trim() ? "ready" : "disabled-no-vapid";
}
export const PUSH_TOPICS = ["pedidos", "entregas", "ofertas"] as const;
export type PushTopic = (typeof PUSH_TOPICS)[number];
/** Chaves locais privadas removidas no logout (listas/despensa do visitante ficam: são do aparelho, sem conta). */
export const PRIVATE_LOCAL_KEYS = ["nexxa-coupon-code"] as const;
export function urlBase64ToUint8Array(base64: string): Uint8Array {
  const pad = "=".repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}
