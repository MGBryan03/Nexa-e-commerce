import { readFileSync } from "fs";
import { describe, expect, it } from "vitest";

// Contrato da Fase 36 (BI): a migration 0027 é a fonte da verdade das
// definições; este teste trava assinatura, permissão, definições
// financeiras e a ausência de PII no payload da RPC.
const sql = readFileSync(
  "drizzle/migrations/0027_fase36_bi_relatorios.sql",
  "utf8",
);

describe("fase36 contrato bi_report", () => {
  it("assinatura, security definer e grants", () => {
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.bi_report(");
    expect(sql).toContain("_from timestamptz");
    expect(sql).toContain("_to timestamptz");
    expect(sql).toContain("_filters jsonb DEFAULT '{}'::jsonb");
    expect(sql).toContain("RETURNS jsonb");
    expect(sql).toContain("SECURITY DEFINER SET search_path = public");
    expect(sql).toContain(
      "REVOKE EXECUTE ON FUNCTION public.bi_report(timestamptz, timestamptz, jsonb)\n  FROM PUBLIC, anon",
    );
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.bi_report(timestamptz, timestamptz, jsonb)\n  TO authenticated",
    );
    expect(sql).not.toContain("TO anon");
  });

  it("exige admin legado OU reports.view, antes de validar filtro", () => {
    expect(sql).toContain("public.has_role(v_uid, 'admin')");
    expect(sql).toContain("public.has_permission(v_uid, 'reports.view')");
    expect(sql).toContain("RAISE EXCEPTION 'bi_forbidden'");
    expect(sql.indexOf("bi_forbidden")).toBeLessThan(
      sql.indexOf("bi_invalid_filter: period"),
    );
  });

  it("cria o recurso reports no RBAC e concede só a quem pode ver custo", () => {
    // 'reports' não existia no CHECK da 0019: a 0027 amplia e semeia.
    expect(sql).toContain("'reports'");
    expect(sql).toContain("INSERT INTO public.rbac_permissions (resource, action)");
    expect(sql).toContain("VALUES ('reports', 'view')");
    expect(sql).toContain(
      "r.slug IN ('proprietario', 'administrador', 'financeiro')",
    );
    // Gerente não tem custo/margem na matriz da Fase 29.
    expect(sql).not.toContain("'gerente'");
  });

  it("definições de pedidos e vendas em centavos inteiros", () => {
    for (const status of [
      "confirmed",
      "preparing",
      "ready_for_delivery",
      "out_for_delivery",
      "delivered",
    ])
      expect(sql).toContain(`'${status}'`);
    expect(sql).toContain("round(subtotal * 100)::bigint");
    expect(sql).toContain("round(discount * 100)::bigint");
    expect(sql).toContain("round(delivery_fee * 100)::bigint");
    // Vendas líquidas = sum(total) dos confirmados, documentado no payload.
    expect(sql).toContain("round(total * 100)::bigint");
    expect(sql).toContain("'vendas_liquidas_cents'");
    expect(sql).toContain("'reconciliation_diff_cents'");
    expect(sql).toContain("'ticket_medio_cents'");
    expect(sql).toContain("'money_unit', 'cents'");
  });

  it("recebidos: paid/partially_refunded, não sandbox, amount-refunded", () => {
    expect(sql).toContain("pt.status IN ('paid', 'partially_refunded')");
    expect(sql).toContain("NOT pt.sandbox");
    expect(sql).toContain("amount_cents - refunded_cents");
    expect(sql).toContain("pt.paid_at >= _from AND pt.paid_at < _to");
    expect(sql).toContain("'recebidos_coorte_cents'");
    expect(sql).toContain("fee_cents");
    // Estornos próprios, sem subtrair duas vezes.
    expect(sql).toContain("public.payment_refunds");
    expect(sql).toContain("pr.status = 'succeeded'");
    expect(sql).toContain("não subtrair de novo");
  });

  it("custo atual rotulado com cobertura, margem sem lucro líquido", () => {
    expect(sql).toContain("public.product_costs");
    expect(sql).toContain("'current_product_costs_no_snapshot'");
    expect(sql).toContain("'cost_is_historical', false");
    expect(sql).toContain("'cost_coverage_units_pct'");
    expect(sql).toContain("'cost_coverage_revenue_pct'");
    expect(sql).toContain("'gross_margin_cents'");
    // Nenhuma chave promete lucro líquido.
    expect(sql).not.toContain("'lucro");
    expect(sql).not.toContain("net_profit");
  });

  it("filtros: departamento/categoria/produto/status/canal/região/timezone", () => {
    for (const key of [
      "department",
      "category",
      "product_id",
      "status",
      "channel",
      "fulfillment_type",
      "region",
      "store_id",
      "timezone",
      "limit",
    ])
      expect(sql).toContain(`v_filters->>'${key}'`);
    // Departamento real é category_slug; categoria é subcategory.
    expect(sql).toContain("p.category_slug = v_department");
    expect(sql).toContain("p.subcategory");
    expect(sql).toContain("o.fulfillment_type = v_channel");
    expect(sql).toContain("o.delivery_cep LIKE v_region_digits");
    expect(sql).toContain("public.delivery_zones");
    // Timezone da loja com fallback.
    expect(sql).toContain("s.timezone");
    expect(sql).toContain("'America/Sao_Paulo'");
    expect(sql).toContain("pg_timezone_names");
  });

  it("quebras, tempo no timezone e período anterior equivalente", () => {
    for (const key of [
      "by_product",
      "by_category",
      "by_department",
      "by_status",
      "by_channel",
      "by_payment_method",
      "by_region",
      "by_cep_prefix_3",
      "by_hour",
      "by_weekday",
      "by_day",
      "comparison",
      "delta_pct",
    ])
      expect(sql).toContain(`'${key}'`);
    expect(sql).toContain("AT TIME ZONE v_tz");
    expect(sql).toContain("v_prev_from := _from - (_to - _from)");
    expect(sql).toContain("generate_series(0, 23)");
    expect(sql).toContain("generate_series(0, 6)");
  });

  it("estoque, operação, clientes, cupons, fidelidade, recorrência, carrinho", () => {
    for (const table of [
      "public.inventory_balances",
      "public.stock_movements",
      "public.stock_lots",
      "public.delivery_slots",
      "public.promotion_redemptions",
      "public.loyalty_transactions",
      "public.order_loyalty_redemptions",
      "public.subscriptions",
      "public.subscription_occurrences",
      "public.abandoned_carts",
    ])
      expect(sql).toContain(table);
    for (const key of [
      "turnover_ratio",
      "no_movement_products",
      "rupture_products",
      "below_minimum_products",
      "losses_qty",
      "expiring_30d_qty",
      "open_late_orders",
      "delivered_late_orders",
      "slot_occupancy",
      "active_customers",
      "repeat_rate_pct",
      "new_customers",
      "coupon_redemptions",
      "points_earned",
      "active_subscriptions",
      "recovery_rate_pct",
    ])
      expect(sql).toContain(`'${key}'`);
  });

  it("sem PII: nenhuma coluna pessoal é lida nem devolvida", () => {
    for (const pii of [
      "customer_name",
      "customer_phone",
      "customer_email",
      "delivery_address",
      "delivery_instructions",
      "full_name",
      "guest_token",
      "receiver_name",
      "'user_id'",
      "'phone'",
      "'email'",
      "'address'",
      "'cep'",
    ])
      expect(sql).not.toContain(pii);
    // Região só como zona ou prefixo de 3 dígitos, nunca o CEP inteiro.
    expect(sql).toContain("left(o.delivery_cep, 3)");
    expect(sql).not.toContain("'delivery_cep', o.delivery_cep");
  });

  it("índices do BI e idempotência", () => {
    for (const idx of [
      "orders_bi_created_status_idx",
      "orders_bi_status_created_idx",
      "order_items_bi_product_idx",
      "payment_transactions_bi_order_status_idx",
      "payment_transactions_bi_paid_idx",
    ])
      expect(sql).toContain(`CREATE INDEX IF NOT EXISTS ${idx}`);
    expect(sql).toContain("ON CONFLICT DO NOTHING");
    expect(sql).not.toMatch(/DROP TABLE|TRUNCATE|DELETE FROM/i);
  });
});
