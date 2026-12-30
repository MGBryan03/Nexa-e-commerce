import { readFileSync } from "fs";
import { describe, expect, it } from "vitest";
const sw = readFileSync("public/sw.js", "utf8");
describe("fase35 contrato sw", () => {
  it("versão e rotas privadas espelham pwa-core", () => {
    expect(sw).toContain("nexxa-pwa-v2");
    for (const r of [
      "admin",
      "conta",
      "carrinho",
      "meus-pedidos",
      "favoritos",
      "listas",
      "minha-despensa",
      "_serverFn",
    ])
      expect(sw).toContain(r);
    expect(sw).toContain("CLEAR_PRIVATE");
    expect(sw).toContain("SKIP_WAITING");
    expect(sw).not.toContain("supabase.co");
  });
  it("migration push owner-only", () => {
    const sql = readFileSync("drizzle/migrations/0026_fase35_pwa_push.sql", "utf8");
    expect(sql).toContain("user_id = auth.uid()");
    expect(sql).toContain("REVOKE ALL ON public.push_subscriptions FROM anon");
  });
});
