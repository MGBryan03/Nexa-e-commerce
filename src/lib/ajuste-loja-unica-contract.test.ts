import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  "drizzle/migrations/0028_mercado_matos_loja_unica_acessos.sql",
  "utf8",
);

describe("ajuste Mercado Matos loja única (0028)", () => {
  it("dev e proprietário com todas as permissões e acessos iguais", () => {
    expect(sql).toContain("'desenvolvedor'");
    expect(sql).toContain("WHERE r.slug IN ('desenvolvedor', 'proprietario')");
    expect(sql).toContain("miguel2002.oliveira@outlook.com");
    expect(sql).toContain("mercadomatos.adm@gmail.com");
    expect(sql).toContain("INSERT INTO public.platform_admins");
    expect(sql).toContain("INSERT INTO public.store_members");
    expect(sql).toContain("'admin'");
  });
  it("identidade vermelha e loja única, sem apagar dados", () => {
    expect(sql).toContain("'mercado-matos'");
    expect(sql).toContain("'#e00202'");
    expect(sql).not.toMatch(/DROP TABLE|TRUNCATE|DELETE FROM/i);
  });
});
