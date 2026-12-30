import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Fase 22 (migration + servidor) — contrato da migration 0013, das
 * server functions e do fallback em orders.functions.ts, sem backend:
 * lê SQL/TS/docs como texto (mesmo padrão de fase21-contract). A
 * migration NÃO foi aplicada; o que só o banco aplicado prova (RLS de
 * verdade, lock sob concorrência, trigger disparando, paridade SQL ×
 * promo-core) fica para a homologação em ambiente identificado.
 */

const sql = readFileSync("drizzle/migrations/0013_fase22_promocoes_cupons.sql", "utf8");
const functions = readFileSync("src/lib/promo.functions.ts", "utf8");
const schemas = readFileSync("src/lib/promo-schemas.ts", "utf8");
const orders = readFileSync("src/lib/orders.functions.ts", "utf8");
const docs = readFileSync("docs/FASE22-PROMOCOES-CUPONS.md", "utf8");

const TABLES = [
  "promotions",
  "promotion_targets",
  "promotion_banners",
  "promotion_showcases",
  "promotion_redemptions",
  "order_promotions",
];

const TYPES = [
  "percent",
  "fixed",
  "promo_price",
  "buy_x_pay_y",
  "progressive_qty",
  "combo",
  "department",
  "brand",
  "flash",
  "first_purchase",
  "customer_coupon",
  "free_shipping",
  "min_order",
];

describe("Fase 22 — migration 0013: escopo e não destrutiva", () => {
  it("declara não aplicada, ordem depois da 0012 e não apaga nada", () => {
    expect(sql).toContain("migration NÃO aplicada");
    expect(sql).toContain("aplicar DEPOIS da 0012");
    // Só a tabela temporária de restante por linha pode ser dropada.
    expect(sql).not.toMatch(/DROP TABLE(?! IF EXISTS promo_line_state)/i);
    expect(sql).not.toMatch(/DROP COLUMN/i);
    for (const table of TABLES) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS public.${table}`);
      expect(sql).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY`);
    }
  });

  it("13 tipos, centavos, percent_bps, status e checks por tipo", () => {
    for (const type of TYPES) expect(sql).toContain(`'${type}'`);
    expect(sql).toContain(
      "percent_bps integer CHECK (percent_bps IS NULL OR percent_bps BETWEEN 1 AND 10000)",
    );
    expect(sql).toContain("amount_cents integer");
    expect(sql).toContain("promo_price_cents integer");
    expect(sql).toContain("combo_price_cents integer");
    expect(sql).toContain("CHECK (status IN ('draft', 'active', 'paused', 'ended'))");
    expect(sql).toContain("promotions_customer_coupon_requires");
    expect(sql).toContain("promotions_buy_x_pay_y_requires");
    expect(sql).toContain("promotions_min_order_requires_minimum");
    expect(sql).toContain("promotions_progressive_requires_tiers");
    expect(sql).toContain("ends_at > starts_at");
    expect(sql).toContain("store_id uuid REFERENCES public.stores(id)");
    expect(sql).toContain("exclusive_group text");
    expect(sql).toContain("audience text NOT NULL DEFAULT 'all'");
    expect(sql).toContain("max_qty integer");
    // Sem custo nesta fase: custo continua só em product_costs (Fase 17).
    expect(sql).not.toMatch(/^\s+cost(_cents|_price)?\s+/m);
  });

  it("cupom único parcial por loja enquanto não encerrou", () => {
    expect(sql).toContain("CREATE UNIQUE INDEX IF NOT EXISTS promotions_coupon_code_key");
    expect(sql).toContain("WHERE coupon_code IS NOT NULL AND status <> 'ended'");
    expect(sql).toContain("coupon_code ~ '^[A-Z0-9][A-Z0-9_-]{2,39}$'");
  });

  it("alvos product/category/department/brand com forma fechada", () => {
    expect(sql).toContain("CHECK (target_type IN ('product', 'category', 'department', 'brand'))");
    expect(sql).toContain("promotion_targets_shape_check");
    expect(sql).toContain("department_slug text REFERENCES public.categories(slug)");
    expect(sql).toContain("promotion_targets_brand_key");
    expect(sql).toContain("lower(brand)");
  });

  it("banners/vitrines: campanha, imagem media, ordem, ativo, janela", () => {
    for (const table of ["promotion_banners", "promotion_showcases"]) {
      expect(sql).toContain(`image_media_id uuid REFERENCES public.media_assets(id)`);
      expect(sql).toContain("campaign text NOT NULL");
      expect(sql).toContain("sort_order integer NOT NULL DEFAULT 0");
      expect(sql).toContain("active boolean NOT NULL DEFAULT true");
    }
    expect(sql).toContain("CHECK (layout IN ('grid', 'carousel', 'hero'))");
  });

  it("redemptions: FK pedido, status redeemed/released, único parcial", () => {
    expect(sql).toContain("order_id uuid NOT NULL REFERENCES public.orders(id)");
    expect(sql).toContain("CHECK (status IN ('redeemed', 'released'))");
    expect(sql).toContain("discount_cents integer NOT NULL CHECK (discount_cents >= 0)");
    expect(sql).toContain(
      "CREATE UNIQUE INDEX IF NOT EXISTS promotion_redemptions_one_redeemed_key",
    );
    expect(sql).toContain("WHERE status = 'redeemed'");
  });

  it("order_promotions: snapshot com promotion_id anulável e regra jsonb", () => {
    expect(sql).toContain("promotion_id uuid REFERENCES public.promotions(id) ON DELETE SET NULL");
    expect(sql).toContain("promotion_name text NOT NULL");
    expect(sql).toContain("rule_snapshot jsonb NOT NULL");
    expect(sql).toContain("order_promotions_one_per_promotion_key");
  });

  it("timezone da loja + janela diária de flash", () => {
    expect(sql).toContain(
      "ADD COLUMN IF NOT EXISTS timezone text NOT NULL DEFAULT 'America/Sao_Paulo'",
    );
    expect(sql).toContain("active_weekdays integer[]");
    expect(sql).toContain("pg_timezone_names");
    expect(sql).toContain("janela que cruza a meia-noite");
  });
});

describe("Fase 22 — migration 0013: RLS", () => {
  it("público lê só automática ativa na janela, sem cupom", () => {
    expect(sql).toContain('"Promoções: leitura pública das automáticas ativas"');
    expect(sql).toContain("coupon_code IS NULL");
    expect(sql).toContain("GRANT SELECT ON public.promotions TO anon");
  });

  it("escrita só admin; redemptions/snapshot só admin ou dono, sem escrita direta", () => {
    expect(sql).toContain('"Promoções: admin gerencia"');
    expect(sql).toContain("public.has_role((select auth.uid()), 'admin')");
    expect(sql).toContain('"Resgates de promoção: admin ou dono lê"');
    expect(sql).toContain('"Promoções do pedido: admin ou dono lê"');
    expect(sql).toContain("REVOKE ALL ON public.promotion_redemptions FROM anon");
    expect(sql).toContain("GRANT SELECT ON public.promotion_redemptions TO authenticated");
    expect(sql).not.toContain(
      "GRANT SELECT, INSERT, UPDATE, DELETE ON public.promotion_redemptions",
    );
    expect(sql).not.toContain("GRANT SELECT, INSERT, UPDATE, DELETE ON public.order_promotions");
  });
});

describe("Fase 22 — migration 0013: RPC place_order_promo", () => {
  it("mesma assinatura de place_order + _coupon_code, só service_role", () => {
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.place_order_promo(");
    expect(sql).toContain(
      "_payment_method text, _notes text, _items jsonb, _coupon_code text DEFAULT NULL",
    );
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.place_order_promo(\n  uuid, uuid, text, text, text, text, date, text, text, text, jsonb, text)\n  FROM PUBLIC, anon, authenticated",
    );
    expect(sql).toContain("TO service_role");
    expect(sql).toContain("result := public.place_order(");
  });

  it("trava aplicáveis FOR UPDATE e valida cupom antes/depois do pedido", () => {
    expect(sql).toContain("ORDER BY p.priority DESC, p.created_at, p.id\n  FOR UPDATE");
    expect(sql).toContain("assert_coupon_valid");
    for (const reason of [
      "not_found",
      "inactive",
      "not_started",
      "expired",
      "usage_limit",
      "customer_limit",
      "first_purchase_only",
      "customer_mismatch",
      "min_order",
      "not_applicable",
      "exclusive_conflict",
    ]) {
      expect(sql).toContain(`invalid_coupon:${reason}`);
    }
  });

  it("calcula desconto em SQL sobre order_items, semântica do promo-core", () => {
    expect(sql).toContain("promotion_discount_cents(");
    expect(sql).toContain("promo_line_state");
    expect(sql).toContain("remaining_cents");
    expect(sql).toContain("blocked_by_non_stackable");
    expect(sql).toContain("used_exclusive_groups");
    expect(sql).toContain("ORDER BY p.priority DESC, p.id");
    // Tipos calculados no SQL (não só validados).
    for (const type of [
      "free_shipping",
      "combo",
      "buy_x_pay_y",
      "progressive_qty",
      "promo_price",
    ]) {
      expect(sql).toContain(`promo.type = '${type}'`);
    }
    expect(sql).toContain("percent_bps");
    expect(sql).toContain("INSERT INTO public.order_promotions");
    expect(sql).toContain("INSERT INTO public.promotion_redemptions");
    expect(sql).toContain("total = greatest(0,");
  });

  it("cancelamento libera redemption uma vez (trigger + função idempotente)", () => {
    expect(sql).toContain(
      "CREATE OR REPLACE FUNCTION public.release_promotion_on_cancel(_order_id uuid)",
    );
    expect(sql).toContain("SET status = 'released'");
    expect(sql).toContain("WHERE order_id = _order_id AND status = 'redeemed'");
    expect(sql).toContain("CREATE TRIGGER orders_release_promotion_on_cancel");
    expect(sql).toContain("AFTER UPDATE OF status ON public.orders");
    expect(sql).toContain("OLD.status <> 'cancelled'");
  });
});

describe("Fase 22 — servidor: promo.functions e orders.functions", () => {
  it("getActivePromotions público com fallback vazio honesto", () => {
    expect(functions).toContain("export const getActivePromotions");
    expect(functions).toContain("migration_applied: false");
    expect(functions).toContain("isMissingPromoMigrationError");
    expect(functions).toContain('.is("coupon_code", null)');
    expect(functions).toContain("promotionRowToCore");
  });

  it("validateCoupon recalcula com promo-core e produtos do banco", () => {
    expect(functions).toContain("export const validateCoupon");
    expect(functions).toContain("evaluatePromotions({");
    expect(functions).toContain('from<ProductPriceRow[]>("products")');
    expect(functions).toContain("coupon_unavailable");
    expect(functions).toContain("COUPON_UNAVAILABLE_MESSAGE");
    // Nunca confia em preço do browser: schema estrito sem campo de preço.
    expect(schemas).toContain("promoCartItemSchema");
    expect(schemas).not.toContain("unitPriceCents: z.");
  });

  it("admin CRUD/duplicar/ativar/encerrar/desempenho com requireSupabaseAuth+campaigns.*", () => {
    for (const fn of [
      "listPromotions",
      "getPromotion",
      "savePromotion",
      "deletePromotion",
      "duplicatePromotion",
      "setPromotionStatus",
      "activatePromotion",
      "endPromotion",
      "getPromotionPerformance",
      "listPromotionBanners",
      "savePromotionBanner",
      "deletePromotionBanner",
      "listPromotionShowcases",
      "savePromotionShowcase",
      "deletePromotionShowcase",
    ]) {
      expect(functions).toContain(`export const ${fn}`);
    }
    expect(functions).toContain("requireSupabaseAuth");
    expect(functions).toContain("await assertPermission(db, userId, permission)");
    expect(functions).toContain('"campaigns.view"');
    expect(functions).toContain('"campaigns.create"');
    expect(functions).toContain('"campaigns.edit"');
    expect(functions).toContain('"campaigns.delete"');
    expect(functions).not.toContain("await assertAdmin(");
    expect(functions).toContain("promotion_redemptions");
  });

  it("orders: couponCode opcional, RPC nova e fallback honesto", () => {
    expect(orders).toContain("couponCode: couponCodeSchema.nullable().optional()");
    expect(orders).toContain('rpc("place_order_promo"');
    expect(orders).toContain("_coupon_code: couponCode");
    expect(orders).toContain("isMissingPromoMigrationError(error)");
    expect(orders).toContain('rpc("place_order", orderArgs)');
    expect(orders).toContain('"coupon_unavailable"');
    expect(orders).toContain('"invalid_coupon"');
    expect(orders).toContain("COUPON_UNAVAILABLE_MESSAGE");
  });

  it("schemas estritos com os 13 tipos e percent_bps", () => {
    for (const type of TYPES) expect(schemas).toContain(`"${type}"`);
    expect(schemas).toContain("percent_bps");
    expect(schemas).toContain(".strict()");
    expect(schemas).toContain("PROMO_MIGRATION_MESSAGE");
  });
});

describe("Fase 22 — docs", () => {
  it("contrato declara não aplicada, fallback e motivos de cupom", () => {
    expect(docs).toContain("migration NÃO aplicada");
    expect(docs).toContain("cupom indisponível");
    expect(docs).toContain("place_order_promo");
    expect(docs).toContain("invalid_coupon:<motivo>");
    expect(docs).toContain("promo-core.ts");
    for (const type of TYPES) expect(docs).toContain(`\`${type}\``);
  });
});
