import { readFileSync } from "fs";
import { describe, expect, it, vi } from "vitest";
import { cacheStrategy, PWA_CACHE_VERSION } from "./pwa-core";
import {
  aalDecision,
  decodeJwtClaimsLite,
  friendlyMfaError,
  mfaEnforcementMode,
  needsMfaChallenge,
  passwordChangeProblem,
  uniqueFriendlyName,
} from "./mfa-core";
import { assertAal2 } from "./mfa-server";
import {
  isStoreScopedRow,
  resolveSingleStoreId,
  singleStoreSlug,
  storeScopeOr,
} from "./store-resolver";
import { handleCronRecorrencia, recurrenceCounts } from "./cron-recorrencia";
import { enabledPresencialPaymentMethods } from "./payment-checkout";

const read = (p: string) => readFileSync(p, "utf8");
const STORE = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const jwt = (claims: Record<string, unknown>) =>
  `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.y`;

describe("correções pré-lançamento: PWA/UX", () => {
  it("cache v2 e favoritos/listas/despensa nunca cacheiam", () => {
    expect(PWA_CACHE_VERSION).toBe("nexxa-pwa-v2");
    for (const p of ["/favoritos", "/listas", "/minha-despensa", "/listas/abc"])
      expect(
        cacheStrategy({
          url: `https://loja.example${p}`,
          origin: "https://loja.example",
          mode: "navigate",
        }),
      ).toBe("network-only");
    const sw = read("public/sw.js");
    expect(sw).toContain("nexxa-pwa-v2");
    for (const r of ["favoritos", "listas", "minha-despensa"]) expect(sw).toContain(r);
  });
  it("PwaManager: waiting worker, aria e alvos 44px", () => {
    const ui = read("src/components/PwaManager.tsx");
    expect(ui).toContain("reg.waiting && navigator.serviceWorker.controller");
    expect(ui).toContain("aria-expanded={showHelp}");
    expect(ui).toContain('aria-controls="pwa-install-help"');
    expect(ui).toContain("min-h-11 min-w-11");
  });
  it("home/sobre sem promessa de mesmo dia/qualidade/WhatsApp/método fixo", () => {
    const home = read("src/routes/index.tsx");
    const sobre = read("src/routes/sobre.tsx");
    for (const banned of ["mesmo dia", "Qualidade garantida", "Pedido pelo WhatsApp"])
      expect(home).not.toContain(banned);
    expect(sobre).not.toContain("Finalize pelo WhatsApp");
    expect(sobre).not.toContain("Pix, dinheiro, cartão de débito e crédito na entrega.");
    expect(sobre).toContain("exibidas e confirmadas no fechamento");
  });
  it(".env.example lista todas VITE_STORE_* sem valores; foco 3px; tabs aria", () => {
    const env = read(".env.example");
    const store = read("src/config/store.ts");
    const names = [...new Set([...store.matchAll(/VITE_STORE_[A-Z_]+/g)].map((m) => m[0]))];
    expect(names.length).toBeGreaterThan(10);
    for (const n of names) expect(env).toContain(`${n}=""`);
    expect(read("src/styles.css")).toContain("outline: 3px solid var(--color-ring)");
    expect(read("src/styles.css")).not.toContain("outline: 2px solid");
    const orders = read("src/components/account/MyOrders.tsx");
    expect(orders).toContain('aria-controls="my-orders-tabpanel"');
    expect(orders).toContain('role="tabpanel"');
  });
});

describe("correções pré-lançamento: MFA/AAL2", () => {
  it("desafio só com nextLevel aal2 em aal1 (conta sem MFA não trava)", () => {
    expect(needsMfaChallenge({ currentLevel: "aal1", nextLevel: "aal2" })).toBe(true);
    expect(needsMfaChallenge({ currentLevel: "aal2", nextLevel: "aal2" })).toBe(false);
    expect(needsMfaChallenge({ currentLevel: "aal1", nextLevel: "aal1" })).toBe(false);
    const auth = read("src/lib/auth.tsx");
    expect(auth).toContain("getAuthenticatorAssuranceLevel");
    expect(read("src/components/account/MfaChallenge.tsx")).toContain("challengeAndVerify");
    expect(read("src/routes/admin.tsx")).toContain("mfaRequired");
    expect(read("src/routes/conta.tsx")).toContain("mfaRequired");
  });
  it("flag padrão report; enforce recusa aal1/ausente, report só registra", async () => {
    expect(mfaEnforcementMode(undefined)).toBe("report");
    expect(mfaEnforcementMode("x")).toBe("report");
    expect(aalDecision("report", "aal1")).toBe("report");
    expect(aalDecision("enforce", "aal1")).toBe("deny");
    expect(aalDecision("enforce", "aal2")).toBe("allow");
    expect(aalDecision("off", null)).toBe("allow");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(
      assertAal2("u1", "teste", {
        authorization: `Bearer ${jwt({ sub: "u1", aal: "aal1" })}`,
        env: {},
      }),
    ).resolves.toBeUndefined();
    await expect(
      assertAal2("u1", "teste", {
        authorization: `Bearer ${jwt({ sub: "u1", aal: "aal1" })}`,
        env: { MFA_ENFORCEMENT: "enforce" },
      }),
    ).rejects.toThrow(/AAL2/);
    await expect(
      assertAal2("u1", "teste", {
        authorization: `Bearer ${jwt({ sub: "u1", aal: "aal2", exp: 9999999999 })}`,
        env: { MFA_ENFORCEMENT: "enforce" },
      }),
    ).resolves.toBeUndefined();
    await expect(
      assertAal2("u1", "teste", { authorization: null, env: { MFA_ENFORCEMENT: "enforce" } }),
    ).rejects.toThrow(/AAL2/);
    warn.mockRestore();
    expect(decodeJwtClaimsLite("lixo")).toBeNull();
    expect(read("src/lib/rbac-server.ts")).toContain("assertAal2(userId");
    expect(read("src/lib/saas.functions.ts")).toContain("assertAal2(userId");
  });
  it("senha logado, friendly único, erro amigável, cancelar/unenroll com prova", () => {
    expect(
      passwordChangeProblem({
        currentPassword: "abc1234567",
        newPassword: "abc1234567",
        confirmPassword: "abc1234567",
      }),
    ).toMatch(/diferente/);
    expect(
      passwordChangeProblem({
        currentPassword: "abc1234567",
        newPassword: "xyz9876543",
        confirmPassword: "xyz9876543",
      }),
    ).toBeNull();
    expect(uniqueFriendlyName(["Mercado Matos", "Mercado Matos 2"])).toBe("Mercado Matos 3");
    expect(friendlyMfaError(new Error("friendly name already exists"))).toMatch(/já existe/i);
    const ui = read("src/components/account/SecurityPrivacy.tsx");
    expect(ui).toContain("Alterar senha e encerrar outras sessões");
    expect(ui).toContain('signOut({ scope: "others" })');
    expect(ui).toContain("cancelUnverified");
    expect(ui).toContain("challengeAndVerify");
    expect(ui).toContain("uniqueFriendlyName");
  });
});

describe("correções pré-lançamento: loja única", () => {
  it("slug do servidor, escopo eq-ou-NULL, resolver falha fechado", async () => {
    expect(singleStoreSlug({ STORE_SLUG: "minha-loja" })).toBe("minha-loja");
    expect(singleStoreSlug({ STORE_SLUG: "inválido!" })).toBe("mercado-matos");
    expect(storeScopeOr(STORE)).toBe(`store_id.eq.${STORE},store_id.is.null`);
    expect(() => storeScopeOr("x;drop")).toThrow();
    expect(isStoreScopedRow(null, STORE)).toBe(true);
    expect(isStoreScopedRow(OTHER, STORE)).toBe(false);
    const db = (rows: unknown) => ({
      from: () => ({
        select: () => ({ eq: () => ({ limit: async () => ({ data: rows, error: null }) }) }),
      }),
    });
    await expect(
      resolveSingleStoreId(db([{ id: STORE, slug: "mercado-matos", active: true }])),
    ).resolves.toBe(STORE);
    await expect(resolveSingleStoreId(db([]))).rejects.toThrow();
    await expect(
      resolveSingleStoreId(
        db([
          { id: STORE, active: true },
          { id: OTHER, active: true },
        ]),
      ),
    ).rejects.toThrow();
  });
  it("checkout/pagamento usa storeId resolvido (pós-backfill não some)", () => {
    const rows = [
      {
        store_id: STORE,
        method: "pix",
        channel: "presencial",
        label: "Pix",
        enabled: true,
        sort_order: 1,
      },
      {
        store_id: OTHER,
        method: "cash",
        channel: "presencial",
        label: "Outra",
        enabled: true,
        sort_order: 2,
      },
    ];
    expect(enabledPresencialPaymentMethods(rows, STORE).map((m) => m.id)).toEqual(["pix"]);
    expect(enabledPresencialPaymentMethods(rows)).toEqual([]);
    expect(read("src/lib/orders.functions.ts")).toContain(
      "enabledPresencialPaymentMethods(rows, storeId)",
    );
    expect(read("src/lib/checkout.functions.ts")).toContain("storeScopeOr(resolvedStoreId)");
    expect(read("src/lib/promo.functions.ts")).toContain("store_id do cliente é ignorado");
    expect(read("src/lib/saas.functions.ts")).toContain("SAAS_TENANT_CREATION_ENABLED");
  });
});

describe("correções pré-lançamento: migration 0035", () => {
  const sql = read("drizzle/migrations/0035_correcoes_pre_lancamento.sql");
  it("rollout report, flags, checklist, gate só enforce preservando service_role/terceiro", () => {
    expect(sql).toContain("mfa_enforcement text NOT NULL DEFAULT 'report'");
    expect(sql).toContain("password_rotation_enforcement text NOT NULL DEFAULT 'report'");
    expect(sql).toContain("account_security_flags");
    expect(sql).toContain("launch_readiness_items");
    for (const key of [
      "senhas_mfa",
      "backup_restore",
      "fotos_contatos_cnpj",
      "provedores",
      "aparelho_real",
    ])
      expect(sql).toContain(`'${key}'`);
    expect(sql).toContain("auth.uid() IS NULL THEN true");
    expect(sql).toContain("_user_id IS DISTINCT FROM auth.uid() THEN true");
    expect(sql).toContain("'service_role' THEN true");
    expect(sql).toContain("public.is_aal2()");
    expect(sql).not.toMatch(/SET NOT NULL/);
  });
  it("backfill/fence nas 19 tabelas, pré-voo 0 pula e >1 falha", () => {
    const tables = [
      "abandoned_carts",
      "categories",
      "couriers",
      "integration_connections",
      "inventory_balances",
      "inventory_counts",
      "media_assets",
      "orders",
      "payment_methods_config",
      "payment_provider_configs",
      "payment_transactions",
      "product_variants",
      "products",
      "promotion_banners",
      "promotion_showcases",
      "promotions",
      "reconciliation_entries",
      "stock_lots",
      "stock_movements",
    ];
    for (const t of tables) {
      expect(sql).toContain(`UPDATE public.${t} SET store_id = v_store WHERE store_id IS NULL;`);
      expect(sql).toContain(
        `CREATE TRIGGER zz_single_store_stamp\n  BEFORE INSERT OR UPDATE OF store_id ON public.${t}`,
      );
    }
    expect(sql).toContain("v_count > 1");
    expect(sql).toContain("nenhuma loja ativa; backfill pulado");
    expect(sql).toContain("preflight_0035: colisão payment_methods_config");
  });
});

describe("correções pré-lançamento: cron/CI/backup/docs", () => {
  it("cron POST autenticado, contagens sem PII, 405/401/500 do auth", async () => {
    const ok = await handleCronRecorrencia(
      new Request("https://x/api/cron/recorrencia", { method: "POST" }),
      {
        authenticate: async () => null,
        runDueSubscriptions: async () => ({
          data: { ok: true, processed: 3, created: 2, notified: 1, expired: 0, email: "a@b.c" },
          error: null,
        }),
      },
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      ok: true,
      processed: 3,
      created: 2,
      notified: 1,
      expired: 0,
    });
    const get = await handleCronRecorrencia(new Request("https://x/api/cron/recorrencia"), {
      authenticate: async () => null,
      runDueSubscriptions: async () => ({ data: null, error: null }),
    });
    expect(get.status).toBe(405);
    const unauthorized = await handleCronRecorrencia(
      new Request("https://x/api/cron/recorrencia", { method: "POST" }),
      {
        authenticate: async () => new Response("Unauthorized", { status: 401 }),
        runDueSubscriptions: async () => ({ data: null, error: null }),
      },
    );
    expect(unauthorized.status).toBe(401);
    expect(recurrenceCounts(null)).toEqual({
      ok: true,
      processed: 0,
      created: 0,
      notified: 0,
      expired: 0,
    });
    expect(read("src/server.ts")).toContain("/api/cron/recorrencia");
    expect(read("src/server.ts")).toContain(".limit(1)");
    expect(read("src/server.ts")).not.toContain('count: "exact", head: true');
  });
  it("CI, drizzle pinado, backup seguro, docs 0034/e7c7132", () => {
    const ci = read(".github/workflows/ci.yml");
    for (const step of [
      "tsc --noEmit",
      "bun run lint",
      "bun run test",
      "bun run build",
      "continue-on-error: true",
    ])
      expect(ci).toContain(step);
    const pkg = JSON.parse(read("package.json")) as { devDependencies: Record<string, string> };
    expect(pkg.devDependencies["drizzle-kit"]).toBe("0.31.11");
    expect(pkg.devDependencies["drizzle-orm"]).toBe("0.45.4");
    const backup = read("scripts/backup/backup.sh");
    expect(backup).toContain("BACKUP_DEST_DIR");
    expect(backup).toContain("sha256sum");
    expect(backup).toContain("manifest.json");
    expect(read("scripts/backup/README.md")).toContain("ainda NÃO existe como evidência");
    for (const doc of [
      "README.md",
      "docs/FASE29-RBAC.md",
      "docs/FASE32-FIDELIDADE-RECORRENCIA.md",
      "docs/ARQUITETURA.md",
    ]) {
      expect(read(doc)).toContain("0034");
      expect(read(doc)).toContain("e7c7132");
    }
  });
});
