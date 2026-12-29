import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { packsNeeded, recipes, scaleAmount } from "./recipes";

// O catálogo oficial vive no banco; as IDs vêm da migração que cria os produtos.
const dir = path.resolve(__dirname, "../../drizzle/migrations");
const sql = readdirSync(dir)
  .filter((f) => f.endsWith(".sql"))
  .map((f) => readFileSync(path.join(dir, f), "utf8"))
  .join("\n");
const catalogIds = new Set([...sql.matchAll(/^\('(\d+)',/gm)].map((m) => m[1]));

describe("receitas", () => {
  it("recalcula proporcionalmente as porções", () => {
    expect(scaleAmount(600, 4, 8)).toBe(1200);
  });
  it("arredonda para embalagens inteiras", () => {
    expect(packsNeeded(1200, 1000)).toBe(2);
    expect(packsNeeded(30, 900)).toBe(1);
  });
  it("só referencia produtos que existem no catálogo do banco", () => {
    expect(catalogIds.size).toBeGreaterThan(200);
    for (const r of recipes)
      for (const i of r.ingredients)
        if (i.productId) expect(catalogIds.has(i.productId)).toBe(true);
  });
});
