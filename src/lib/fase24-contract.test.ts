import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Fase 24 (migration + schemas) — contrato da migration 0015 e de
 * payment-schemas.ts, sem backend: lê SQL/TS como texto (mesmo padrão
 * de fase22-contract). A migration NÃO foi aplicada; o que só o banco
 * aplicado prova (RLS de verdade, lock sob concorrência, webhook real
 * do provedor, paridade SQL × schemas) fica para a homologação em
 * ambiente identificado.
 */

const sql = readFileSync("drizzle/migrations/0015_fase24_pagamentos_conciliacao.sql", "utf8");
const schemas = readFileSync("src/lib/payment-schemas.ts", "utf8");

const TABLES = [
  "payment_provider_configs",
  "payment_methods_config",
  "payment_transactions",
  "payment_events",
  "payment_refunds",
  "reconciliation_entries",
  "payment_audit_log",
];

const METHODS = ["cash", "card_on_delivery", "pix", "pix_online", "card_online"];

const STATUSES = [
  "pending",
  "processing",
  "authorized",
  "paid",
  "failed",
  "expired",
  "cancelled",
  "partially_refunded",
  "refunded",
  "disputed",
];

describe("Fase 24 — migration 0015: escopo e não destrutiva", () => {
  it("declara não aplicada, ordem depois da 0014 e não apaga nada", () => {
    expect(sql).toContain("migration NÃO aplicada");
    expect(sql).toContain("aplicar DEPOIS da 0014");
    expect(sql).not.toMatch(/DROP TABLE/i);
    expect(sql).not.toMatch(/DROP COLUMN/i);
    expect(sql).not.toMatch(/DELETE FROM/i);
    for (const table of TABLES) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS public.${table}`);
      expect(sql).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY`);
    }
  });

  it("sem nenhuma coluna de cartão ou credencial", () => {
    // Coluna de PAN/CVV/validade/portador/senha/chave não existe: o
    // nome só pode aparecer na lista de chaves proibidas do jsonb.
    expect(sql).not.toMatch(
      /^\s+(pan|card_number|card_num|cvv|cvc|card_expiry|card_holder|password|api_key|access_token|client_secret)\s+/m,
    );
    expect(sql).toContain("payment_jsonb_has_forbidden_keys");
    for (const key of ["'pan'", "'cardnumber'", "'cvv'", "'apikey'", "'secret'"]) {
      expect(sql).toContain(key);
    }
    // secret_ref é só o nome (padrão maiúsculo), nunca o valor.
    expect(sql).toContain("CHECK (secret_ref IS NULL OR secret_ref ~ '^[A-Z][A-Z0-9_]{2,127}$')");
    expect(sql).toContain("webhook_secret_ref");
  });

  it("orders.payment_method aceita online sem mudar o legado", () => {
    expect(sql).toContain("orders_payment_method_check");
    for (const method of METHODS) {
      expect(sql).toContain(`'${method}'`);
      expect(schemas).toContain(`"${method}"`);
    }
  });
});

describe("Fase 24 — provedor e métodos: nasce desativado", () => {
  it("provider NULL, enabled=false, sandbox, portão de produção", () => {
    expect(sql).toContain("provider text CHECK (provider IS NULL");
    expect(sql).toContain("environment text NOT NULL DEFAULT 'sandbox'");
    expect(sql).toContain("CHECK (environment IN ('sandbox', 'production'))");
    expect(sql).toContain("enabled boolean NOT NULL DEFAULT false");
    expect(sql).toContain("payment_provider_configs_enabled_requires_gate");
    expect(sql).toContain("environment = 'sandbox' OR homologated_at IS NOT NULL");
    expect(sql).toContain("payment_provider_configs_no_provider_shape");
    // Seed do estado inicial desativado.
    expect(sql).toContain(
      "INSERT INTO public.payment_provider_configs (store_id, provider, environment, enabled)",
    );
    expect(sql).toContain("SELECT NULL, NULL, 'sandbox', false");
  });

  it("métodos: presencial habilitado, online desabilitado (seed)", () => {
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.payment_methods_config");
    expect(sql).toContain("payment_methods_config_channel_shape");
    expect(sql).toContain("('cash', 'presencial', 'Dinheiro', true, 10)");
    expect(sql).toContain(
      "('card_on_delivery', 'presencial', 'Cartão na entrega/retirada', true, 20)",
    );
    expect(sql).toContain("('pix', 'presencial', 'Pix na entrega/retirada', true, 30)");
    expect(sql).toContain("('pix_online', 'online', 'Pix online', false, 40)");
    expect(sql).toContain("('card_online', 'online', 'Cartão online', false, 50)");
    // Leitura pública dos métodos (checkout do visitante), sem segredo.
    expect(sql).toContain('"Pagamentos: métodos são públicos"');
    expect(sql).toContain("GRANT SELECT ON public.payment_methods_config TO anon");
  });
});

describe("Fase 24 — payment_transactions", () => {
  it("status financeiro separado, centavos e checks de valor", () => {
    for (const status of STATUSES) expect(sql).toContain(`'${status}'`);
    expect(sql).toContain("order_id uuid NOT NULL REFERENCES public.orders(id)");
    expect(sql).toContain("amount_cents integer NOT NULL CHECK (amount_cents > 0)");
    expect(sql).toContain("fee_cents integer NOT NULL DEFAULT 0 CHECK (fee_cents >= 0)");
    expect(sql).toContain("CHECK (net_cents = amount_cents - fee_cents)");
    expect(sql).toContain("CHECK (fee_cents <= amount_cents)");
    expect(sql).toContain("CHECK (refunded_cents <= amount_cents)");
    expect(sql).toContain("sandbox boolean NOT NULL DEFAULT true");
    expect(sql).toContain("change_for_cents");
    expect(sql).toContain("payment_transactions_change_shape");
  });

  it("idempotência, cobrança única por provedor, um capturado por pedido", () => {
    expect(sql).toContain("payment_transactions_idempotency_key");
    expect(sql).toContain("ON public.payment_transactions (idempotency_key)");
    expect(sql).toContain("payment_transactions_provider_charge_key");
    expect(sql).toContain("ON public.payment_transactions (provider, provider_charge_id)");
    expect(sql).toContain("payment_transactions_one_captured_per_order_key");
    expect(sql).toContain("WHERE status IN ('authorized', 'paid', 'partially_refunded',");
  });

  it("Pix QR/copia-e-cola/expiração e checkout hospedado https", () => {
    expect(sql).toContain("pix_qr_payload text");
    expect(sql).toContain("pix_copy_paste text");
    expect(sql).toContain("pix_expires_at timestamptz");
    expect(sql).toContain("payment_transactions_pix_shape");
    expect(sql).toContain("hosted_checkout_url text");
    expect(sql).toContain("hosted_checkout_url ~ '^https://'");
    expect(sql).toContain("payment_transactions_presencial_shape");
    expect(sql).toContain("payment_transactions_online_shape");
  });
});

describe("Fase 24 — eventos, estornos, conciliação, auditoria", () => {
  it("webhook inbox idempotente com hash e payload sanitizado", () => {
    expect(sql).toContain("payment_events_provider_event_key");
    expect(sql).toContain("ON public.payment_events (provider, provider_event_id)");
    expect(sql).toContain("payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$')");
    expect(sql).toContain("signature_valid boolean NOT NULL");
    expect(sql).toContain("sanitized_payload jsonb NOT NULL");
    expect(sql).toContain("CHECK (processing_status IN ('processed', 'duplicate', 'rejected'))");
    expect(sql).toContain("duplicate_count integer NOT NULL DEFAULT 0");
    expect(sql).toContain("payment_events_rejected_shape");
  });

  it("estornos com idempotência e teto no RPC", () => {
    expect(sql).toContain("payment_refunds_idempotency_key");
    expect(sql).toContain("payment_refunds_provider_refund_key");
    expect(sql).toContain(
      "CHECK (status IN (\n    'requested', 'processing', 'succeeded', 'failed', 'cancelled'))",
    );
    for (const reason of [
      "customer_request",
      "order_cancelled",
      "duplicate_charge",
      "amount_error",
      "product_issue",
      "other",
    ]) {
      expect(sql).toContain(`'${reason}'`);
      expect(schemas).toContain(`"${reason}"`);
    }
  });

  it("conciliação com divergência, diferença e dedupe", () => {
    for (const type of [
      "matched",
      "amount_mismatch",
      "fee_mismatch",
      "status_mismatch",
      "missing_local",
      "missing_provider",
      "duplicate_charge",
      "refund_mismatch",
      "paid_for_cancelled_order",
      "unknown_charge",
    ]) {
      expect(sql).toContain(`'${type}'`);
      expect(schemas).toContain(`"${type}"`);
    }
    expect(sql).toContain("reconciliation_entries_dedupe_key");
    expect(sql).toContain("difference_cents");
    expect(sql).toContain("= reported_amount_cents - expected_amount_cents");
    expect(sql).toContain("CHECK (status IN ('matched', 'divergent', 'resolved', 'ignored'))");
  });

  it("auditoria imutável", () => {
    expect(sql).toContain("payment_audit_log_immutable");
    expect(sql).toContain("BEFORE UPDATE OR DELETE ON public.payment_audit_log");
    expect(sql).toContain("CHECK (actor_type IN ('admin', 'system', 'webhook', 'customer'))");
  });
});

describe("Fase 24 — RLS: admin lê, cliente só o próprio, escrita só RPC/service", () => {
  it("policies de leitura por has_role e dono do pedido", () => {
    expect(sql).toContain('"Pagamentos: admin lê provedor"');
    expect(sql).toContain('"Pagamentos: admin ou dono lê transação"');
    expect(sql).toContain('"Pagamentos: admin ou dono lê estorno"');
    expect(sql).toContain('"Pagamentos: admin lê eventos"');
    expect(sql).toContain('"Pagamentos: admin lê conciliação"');
    expect(sql).toContain('"Pagamentos: admin lê auditoria"');
    expect(sql).toContain("public.has_role((select auth.uid()), 'admin')");
    expect(sql).toContain("o.user_id = (select auth.uid())");
  });

  it("nenhum grant de escrita para anon/authenticated", () => {
    expect(sql).not.toMatch(/GRANT (SELECT, )?(INSERT|UPDATE|DELETE)[^;]*TO (anon|authenticated)/);
    for (const table of TABLES) {
      expect(sql).toContain(`GRANT ALL ON public.${table} TO service_role`);
    }
    expect(sql).toContain(
      "REVOKE ALL ON public.payment_transactions FROM PUBLIC, anon, authenticated",
    );
    expect(sql).toContain("GRANT SELECT ON public.payment_transactions TO authenticated");
  });
});

describe("Fase 24 — RPCs service_role", () => {
  it("record_payment_event: assinatura, duplicado, fora de ordem, valor", () => {
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.record_payment_event(");
    expect(sql).toContain("invalid_signature");
    expect(sql).toContain("forbidden_payload_keys");
    expect(sql).toContain("'duplicate', true");
    expect(sql).toContain("duplicate_count = duplicate_count + 1");
    expect(sql).toContain("payload_mismatch");
    expect(sql).toContain("out_of_order");
    expect(sql).toContain("payment_status_transition_ok(tx.status, _reported_status)");
    expect(sql).toContain("amount_mismatch");
    expect(sql).toContain("unknown_charge");
    expect(sql).toContain("missing_local");
    expect(sql).toContain("paid_for_cancelled_order");
    expect(sql).toContain("already_in_status");
    // Webhook nunca muda o status operacional do pedido.
    expect(sql).not.toMatch(/UPDATE public\.orders SET\s+status/);
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.record_payment_event(\n  text, text, text, text, boolean, text, jsonb, text, integer, integer,\n  text, integer, timestamptz)\n  FROM PUBLIC, anon, authenticated",
    );
  });

  it("manual_confirm_presencial: admin, presencial, total do pedido", () => {
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.manual_confirm_presencial(");
    expect(sql).toContain("public.has_role(_actor_id, 'admin')");
    expect(sql).toContain("_method NOT IN ('cash', 'card_on_delivery', 'pix')");
    expect(sql).toContain("amount := round(ord.total * 100)::integer");
    expect(sql).toContain("ord.fulfillment_type NOT IN ('delivery', 'pickup')");
    expect(sql).toContain("online_payment_pending");
    expect(sql).toContain("order_already_paid");
    expect(sql).toContain("change_only_for_cash");
    expect(sql).toContain("received_below_total");
  });

  it("request_refund: admin, teto com estornos abertos, online aguarda webhook", () => {
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.request_refund(");
    expect(sql).toContain("refund_exceeds_amount");
    expect(sql).toContain("tx.refunded_cents + open_refunds + _amount_cents > tx.amount_cents");
    expect(sql).toContain("transaction_not_refundable");
    expect(sql).toContain("'requested'");
    expect(sql).toContain("idempotency_conflict");
  });

  it("as três RPCs são só service_role; helpers sem EXECUTE na API", () => {
    for (const fn of ["record_payment_event", "manual_confirm_presencial", "request_refund"]) {
      expect(sql).toContain(`GRANT EXECUTE ON FUNCTION public.${fn}(`);
    }
    expect(sql).toContain("TO service_role");
    expect(sql).not.toMatch(
      /GRANT EXECUTE ON FUNCTION public\.(record_payment_event|manual_confirm_presencial|request_refund)\([^;]*TO (anon|authenticated)/,
    );
    expect(sql).toContain("FROM PUBLIC, anon, authenticated, service_role");
  });

  it("transições SQL espelham payment-schemas.ts", () => {
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.payment_status_transition_ok(");
    for (const pair of [
      "('pending', 'paid')",
      "('processing', 'paid')",
      "('authorized', 'paid')",
      "('paid', 'partially_refunded')",
      "('partially_refunded', 'refunded')",
      "('disputed', 'paid')",
    ]) {
      expect(sql).toContain(pair);
    }
    expect(sql).not.toContain("('paid', 'processing')");
    expect(sql).not.toContain("('refunded', 'paid')");
    expect(schemas).toContain("canTransitionPaymentStatus");
    expect(schemas).toContain("PAYMENT_TRANSITIONS");
  });
});

describe("Fase 24 — schemas", () => {
  it("estritos, métodos/status e padrões desativados", () => {
    for (const method of METHODS) expect(schemas).toContain(`"${method}"`);
    for (const status of STATUSES) expect(schemas).toContain(`"${status}"`);
    expect(schemas).toContain(".strict()");
    expect(schemas).toContain("DEFAULT_PAYMENT_PROVIDER_CONFIG");
    expect(schemas).toContain("DEFAULT_PAYMENT_METHODS_CONFIG");
    expect(schemas).toContain("PAYMENT_MIGRATION_MESSAGE");
    expect(schemas).toContain("migration 0015");
    expect(schemas).toContain("hasForbiddenPaymentKeys");
    expect(schemas).toContain("paymentSecretRefSchema");
    // Schema não aceita campo de cartão/credencial como entrada.
    expect(schemas).not.toMatch(/card_number:\s*z\./);
    expect(schemas).not.toMatch(/cvv:\s*z\./);
    expect(schemas).not.toMatch(/api_key:\s*z\./);
  });
});
