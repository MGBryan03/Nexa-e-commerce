import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Fase 32 — contrato de fidelidade/recorrência (banco/core), sem backend:
 * lê a migration 0023 e o core/engagement como texto (padrão
 * fase30-contract). A migration NÃO foi aplicada; RLS real, triggers
 * deferred, FIFO sob concorrência e pg_cron só a homologação em ambiente
 * identificado prova.
 */

const sql = readFileSync("drizzle/migrations/0023_fase32_fidelidade_recorrencia.sql", "utf8");
const config = readFileSync("src/config/loyalty.ts", "utf8");
const loyalty = readFileSync("src/lib/loyalty.ts", "utf8");
const recurrence = readFileSync("src/lib/recurrence.ts", "utf8");
const engagement = readFileSync("src/lib/engagement.ts", "utf8");
const types = readFileSync("src/integrations/supabase/types.ts", "utf8");

/** Recorta o corpo de uma função SQL p/ asserções de escopo. */
function sqlFunction(name: string): string {
  const start = sql.indexOf(`FUNCTION public.${name}(`);
  expect(start, `função ${name} existe`).toBeGreaterThan(-1);
  const end = sql.indexOf("\nEND $$;", start);
  expect(end, `função ${name} termina`).toBeGreaterThan(start);
  return sql.slice(start, end);
}

const TABLES = [
  "loyalty_settings",
  "loyalty_tiers",
  "loyalty_rewards",
  "loyalty_campaigns",
  "loyalty_point_allocations",
  "order_loyalty_redemptions",
  "subscription_items",
  "subscription_occurrences",
];

describe("migration 0023 — tabelas, seed e RLS", () => {
  it("declara não aplicada e cria as tabelas com RLS, sem apagar legado", () => {
    expect(sql).toContain("esta migration não foi aplicada");
    for (const table of TABLES) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS public.${table}`);
      expect(sql).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY`);
    }
    expect(sql).not.toMatch(/DROP TABLE/i);
    expect(sql).not.toMatch(/DROP COLUMN/i);
  });

  it("settings singleton com regras confirmadas e resgate ligado", () => {
    expect(sql).toContain("id boolean PRIMARY KEY DEFAULT true CHECK (id)");
    expect(sql).toContain("VALUES (true, true, 1, 20, 500, 0.20, 12, true)");
    expect(sql).toContain("redemption_enabled boolean NOT NULL DEFAULT true");
    expect(config).toContain("redemptionEnabled: true");
    // Cliente lê ativa; admin CRUD via has_role.
    expect(sql).toContain("USING (active OR public.has_role(auth.uid(), 'admin'))");
  });

  it("tiers seed inativos, multiplier 1 e benefit null (sem fictício)", () => {
    for (const name of ["Bronze", "Prata", "Ouro", "Diamante"])
      expect(sql).toContain(`('${name}',`);
    expect(sql).toContain("('Bronze', 0, 1, NULL, false, 1)");
    expect(sql).toContain("min_lifetime_points integer NOT NULL");
    expect(sql).toContain("benefit text CHECK");
  });

  it("rewards/campaigns com validade e leitura só de ativos vigentes", () => {
    expect(sql).toContain("CHECK (discount_type IN ('percent', 'fixed', 'free_shipping'))");
    expect(sql).toContain("points_cost integer NOT NULL");
    expect(sql).toContain("limit_per_user integer");
    expect(sql).toContain("bonus_points integer NOT NULL DEFAULT 0");
    expect(sql).toContain("min_subtotal numeric(10,2) NOT NULL DEFAULT 0");
    expect(
      sql.match(/CREATE POLICY "(Recompensas|Campanhas): cliente lê ativas vigentes"/g)?.length,
    ).toBe(2);
  });
});

describe("ledger por lotes", () => {
  it("novos kinds e colunas com unicidade de earn/idempotência", () => {
    expect(sql).toContain("'bonus', 'reward', 'reversal'");
    for (const col of [
      "expires_at timestamptz",
      "campaign_id uuid",
      "reward_id uuid",
      "earn_key text",
      "idempotency_key text",
      "reversal_of uuid",
      "metadata jsonb NOT NULL DEFAULT '{}'::jsonb",
    ])
      expect(sql).toContain(col);
    expect(sql).toContain("loyalty_transactions_earn_key_key");
    expect(sql).toContain("loyalty_transactions_idempotency_key_key");
    expect(sql).toContain("UNIQUE (debit_id, credit_id)");
  });

  it("saldo lot-based com debt/lifetime ao final, available nunca negativo", () => {
    const balance = sqlFunction("loyalty_balance");
    expect(balance).toContain(
      "RETURNS TABLE(available integer, pending integer, earned_total integer,",
    );
    expect(balance).toContain("expired integer, debt integer, lifetime_points integer)");
    expect(balance).toContain("greatest(0, agg.live_remaining - deb.unallocated)");
    expect(balance).toContain("greatest(0, deb.unallocated - agg.live_remaining)");
    expect(sql).toContain("DROP FUNCTION IF EXISTS public.my_loyalty_balance()");
  });

  it("guard imutável, lock por usuário, mínimo só no redeem direto", () => {
    const guard = sqlFunction("guard_loyalty_tx");
    expect(guard).toContain("loyalty_immutable");
    expect(guard).toContain("pg_advisory_xact_lock(hashtext('loyalty:'");
    expect(guard).toContain("IF NEW.kind = 'redeem' AND bal <");
    expect(guard).toContain("loyalty_insufficient_balance");
    expect(guard).toContain("loyalty_redemption_disabled");
  });

  it("alocação FIFO automática débito->crédito e dívida abatida por crédito novo", () => {
    const allocate = sqlFunction("loyalty_allocate_debit");
    expect(allocate).toContain("ORDER BY (t.id = d.reversal_of) DESC");
    expect(sql).toContain("CREATE TRIGGER loyalty_allocate_after");
    expect(sqlFunction("loyalty_allocate_after_tx")).toContain("t.kind IN ('reversal', 'adjust')");
  });
});

describe("earn deferred, cancelamento e devolução parcial", () => {
  it("trigger deferred relê a linha final (subtotal-discount)", () => {
    expect(sql).toContain("CREATE CONSTRAINT TRIGGER orders_loyalty");
    expect(sql).toContain("DEFERRABLE INITIALLY DEFERRED");
    const sync = sqlFunction("sync_order_loyalty");
    expect(sync).toContain("SELECT * INTO cur FROM public.orders WHERE id = NEW.id");
    expect(sync).toContain("base_amount := greatest(0, cur.subtotal - cur.discount)");
    expect(sync).toContain("camp.multiplier");
    expect(sync).toContain("tier_mult");
    expect(sync).toContain("'bonus:order:'");
  });

  it("cancelamento: pending cancela, confirmed reverte, resgate devolve por lote", () => {
    const sync = sqlFunction("sync_order_loyalty");
    expect(sync).toContain("SET status = 'cancelled'");
    expect(sync).toContain("'reversal:order-cancel:'");
    expect(sync).toContain("'reversal:redemption:'");
    expect(sync).toContain("alloc.expires_at");
    expect(sync).toContain("reversed_at = now()");
  });

  it("devolução parcial idempotente por fração acumulada, admin/service", () => {
    const reverse = sqlFunction("loyalty_reverse_order_points");
    expect(reverse).toContain("_fraction numeric");
    expect(reverse).toContain("'reversal:order-partial:'");
    expect(reverse).toContain("has_role(auth.uid(), 'admin')");
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.loyalty_reverse_order_points(uuid, numeric, text)",
    );
  });
});

describe("place_order_loyalty", () => {
  it("assinatura = checkout (0014) + pontos/reward, service_role apenas", () => {
    const fn = sqlFunction("place_order_loyalty");
    expect(fn).toContain("_abandoned_session_key_hash text DEFAULT NULL");
    expect(fn).toContain("_loyalty_points integer DEFAULT 0");
    expect(fn).toContain("_reward_id uuid DEFAULT NULL");
    expect(fn).toContain("result := public.place_order_checkout(");
    expect(sql).toContain(
      "uuid, uuid, text, text, text, text, date, text, text, text, jsonb, text,\n  text, text, text, text, text, text, integer, uuid)",
    );
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION public\.place_order_loyalty\([\s\S]*?FROM PUBLIC, anon, authenticated;/,
    );
  });

  it("valida teto/saldo/reward e erro loyalty_* derruba a transação", () => {
    const fn = sqlFunction("place_order_loyalty");
    for (const code of [
      "loyalty_user_required",
      "loyalty_redemption_disabled",
      "loyalty_min_redeem",
      "loyalty_cap_exceeded",
      "loyalty_insufficient_balance",
      "loyalty_reward_unavailable",
      "loyalty_reward_out_of_stock",
      "loyalty_reward_limit",
      "loyalty_idempotency_conflict",
    ])
      expect(fn).toContain(`RAISE EXCEPTION '${code}'`);
    expect(fn).toContain("promo_shipping_cents");
    expect(fn).toContain("'loyalty_discount_cents'");
    expect(fn).toContain("delivery_fee = CASE WHEN shipping_cents > 0 THEN 0");
  });
});

describe("recorrência multi-item e propostas", () => {
  it("subscriptions: product nullable, frequência sincronizada, sem unique legado", () => {
    expect(sql).toContain("ALTER COLUMN product_id DROP NOT NULL");
    expect(sql).toContain("DROP INDEX IF EXISTS public.subscriptions_one_open_per_product");
    expect(sql).toContain("'weekly', 'biweekly', 'monthly', 'custom'");
    expect(sql).toContain("interval_days BETWEEN 1 AND 90");
    expect(sql).toContain("fulfillment_type text NOT NULL DEFAULT 'delivery'");
    expect(sql).toContain(
      "INSERT INTO public.subscription_items (subscription_id, product_id, quantity)",
    );
    const validate = sqlFunction("validate_subscription");
    expect(validate).toContain("Recorrência de entrega exige CEP, endereço e faixa");
    expect(validate).toContain("app.subscription_system");
  });

  it("occurrences unique por assinatura+data com snapshot e status do contrato", () => {
    expect(sql).toContain("UNIQUE (subscription_id, occurrence_date)");
    expect(sql).toContain("CHECK (status IN ('proposed', 'awaiting_confirmation', 'confirmed',");
    expect(sql).toContain("items_snapshot jsonb NOT NULL");
    expect(sql).toContain("total_cents integer NOT NULL");
  });

  it("process_due: lock, validações, notificação por preferência, sem pedido", () => {
    const fn = sqlFunction("process_due_subscriptions");
    expect(fn).toContain("_now timestamptz DEFAULT now(), _limit integer DEFAULT 100");
    expect(fn).toContain("pg_advisory_xact_lock(hashtext('process-due-subscriptions'))");
    expect(fn).toContain("FOR UPDATE SKIP LOCKED");
    expect(fn).toContain("public.stock_available(item.product_id,");
    expect(fn).toContain("delivery_slot_full");
    expect(fn).toContain("delivery_closure");
    expect(fn).toContain("recurring_reminder");
    expect(fn).toContain("ON CONFLICT (subscription_id, occurrence_date) DO NOTHING");
    expect(fn).not.toContain("INSERT INTO public.orders");
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION public\.process_due_subscriptions\(timestamptz, integer\)\s+FROM PUBLIC, anon, authenticated;/,
    );
  });

  it("pg_cron exception-safe diário 09:00 UTC com status documentado", () => {
    expect(sql).toContain("scheduler_enabled boolean NOT NULL DEFAULT true");
    expect(sql).toContain("scheduler_status text NOT NULL");
    expect(sql).toContain("'fase32-process-due-subscriptions', '0 9 * * *'");
    expect(sql).toContain("pg_cron_unavailable_manual_or_external");
    expect(sql).toContain("EXCEPTION WHEN OTHERS THEN");
  });

  it("confirm/skip do dono e relatórios admin", () => {
    expect(sqlFunction("confirm_subscription_occurrence")).toContain("occ.user_id <> auth.uid()");
    expect(sqlFunction("skip_subscription_occurrence")).toContain("occ.user_id <> auth.uid()");
    expect(sqlFunction("loyalty_admin_report")).toContain("has_role(auth.uid(), 'admin')");
    expect(sqlFunction("recurrence_admin_report")).toContain("has_role(auth.uid(), 'admin')");
  });
});

describe("core/engagement/types da Fase 32", () => {
  it("core puro: tier, teto em centavos, expiração, custom e proposta", () => {
    expect(loyalty).toContain("export function tierForPoints");
    expect(loyalty).toContain("export function redeemCapCents");
    expect(loyalty).toContain("export function pointsExpiryDate");
    expect(recurrence).toContain("export function intervalForFrequencyType");
    expect(recurrence).toContain("export function nextOccurrenceDate");
    expect(recurrence).toContain("export function deriveProposalProblems");
  });

  it("engagement busca programa/propostas e confirma/pula via RPC", () => {
    for (const fn of [
      "fetchLoyaltySettings",
      "fetchLoyaltyTiers",
      "fetchLoyaltyRewards",
      "fetchLoyaltyCampaigns",
      "fetchLoyaltyProgram",
      "fetchSubscriptionProposals",
      "confirmSubscriptionOccurrence",
      "skipSubscriptionOccurrence",
    ])
      expect(engagement).toContain(`export async function ${fn}`);
    expect(engagement).toContain('rpc("confirm_subscription_occurrence"');
    expect(engagement).toContain('rpc("skip_subscription_occurrence"');
  });

  it("types manuais consistentes com a 0023", () => {
    for (const table of TABLES) expect(types).toContain(`${table}: {`);
    expect(types).toContain("place_order_loyalty: {");
    expect(types).toContain("process_due_subscriptions: {");
    expect(types).toContain("debt: number;");
    expect(types).toContain("lifetime_points: number;");
  });
});
