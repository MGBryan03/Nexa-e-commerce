import { describe, expect, it } from "vitest";
import {
  buildManifest,
  cacheStrategy,
  canCheckoutOffline,
  installInstructions,
  pushSupport,
  shouldShowInstall,
  staleLabel,
  urlBase64ToUint8Array,
} from "./pwa-core";
const O = "https://loja.example";
describe("fase35 pwa", () => {
  it("manifest white-label válido com maskable e cores hex", () => {
    const m = buildManifest({
      name: "Mercado Matos",
      description: "x",
      themeColor: "oklch(0.5 0.2 293)",
    });
    expect(m.display).toBe("standalone");
    expect(m.theme_color).toMatch(/^#[0-9a-f]{6}$/);
    expect(m.icons.some((i) => i.purpose === "maskable" && i.sizes === "512x512")).toBe(true);
    expect(m.icons.some((i) => i.sizes === "192x192")).toBe(true);
  });
  it("nunca cacheia privado/autenticado/financeiro", () => {
    for (const p of [
      "/admin",
      "/conta",
      "/carrinho",
      "/meus-pedidos",
      "/_serverFn/x",
      "/lista/abc",
    ])
      expect(cacheStrategy({ url: O + p, origin: O, mode: "navigate" })).toBe("network-only");
    expect(cacheStrategy({ url: "https://x.supabase.co/rest/v1/orders", origin: O })).toBe(
      "network-only",
    );
    expect(cacheStrategy({ url: O + "/assets/app.js", origin: O, method: "POST" })).toBe(
      "network-only",
    );
    expect(cacheStrategy({ url: O + "/assets/app.js", origin: O, hasAuthorization: true })).toBe(
      "network-only",
    );
  });
  it("estático cache-first, navegação pública network-first, foto pública SWR", () => {
    expect(cacheStrategy({ url: O + "/assets/app-abc.js", origin: O })).toBe("cache-first");
    expect(cacheStrategy({ url: O + "/", origin: O, mode: "navigate" })).toBe("network-first");
    expect(cacheStrategy({ url: "https://cdn.example/foto.webp", origin: O })).toBe(
      "stale-while-revalidate",
    );
  });
  it("offline não finaliza e stale é rotulado", () => {
    expect(canCheckoutOffline()).toBe(false);
    expect(staleLabel(new Date(Date.now() - 30 * 60000).toISOString(), new Date())).toContain(
      "há 30 min",
    );
    expect(staleLabel(null, new Date())).toContain("desatualizados");
  });
  it("instalação por plataforma e snooze", () => {
    expect(installInstructions("iPhone Safari").platform).toContain("iOS");
    expect(installInstructions("Android Chrome").steps.join()).toContain("Instalar");
    expect(shouldShowInstall({ standalone: true, dismissedAt: null, now: 0 })).toBe(false);
    expect(shouldShowInstall({ standalone: false, dismissedAt: 1000, now: 2000 })).toBe(false);
    expect(shouldShowInstall({ standalone: false, dismissedAt: 0, now: 15 * 86400000 })).toBe(true);
  });
  it("push sem VAPID fica desativado, nunca simulado", () => {
    const base = { hasServiceWorker: true, hasPushManager: true, hasNotification: true };
    expect(pushSupport(base)).toBe("disabled-no-vapid");
    expect(pushSupport({ ...base, vapidPublicKey: "abc" })).toBe("ready");
    expect(pushSupport({ ...base, hasPushManager: false })).toBe("unsupported");
    expect([...urlBase64ToUint8Array("AQID")]).toEqual([1, 2, 3]);
  });
});
import { pwaIconPng } from "./pwa-icon";
describe("ícone gerado", () => {
  it("PNG válido 192", async () => {
    const png = await pwaIconPng(192, "#0a7a42");
    expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(new DataView(png.buffer, png.byteOffset).getUint32(16)).toBe(192);
  });
});
