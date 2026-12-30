import { readFileSync } from "fs";
import { describe, expect, it } from "vitest";

const sql = readFileSync("drizzle/migrations/0034_auditoria_final_homologacao.sql", "utf8");
const orders = readFileSync("src/lib/orders.functions.ts", "utf8");

const fn = (name: string) => {
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`);
  expect(start, name).toBeGreaterThanOrEqual(0);
  const end = sql.indexOf("\nEND $$;", start);
  return sql.slice(start, end);
};

describe("0034 — substituição ajusta dinheiro e estoque", () => {
  const decide = fn("admin_decide_substitution");
  it("applied/removed ajusta subtotal/total pelo diff, nunca negativo", () => {
    expect(decide).toContain("v_new_subtotal_cents");
    expect(decide).toContain("v_new_total_cents");
    expect(decide).toContain("substitution_total_negative");
    expect(decide).toContain("'total_changed', _decision IN ('applied', 'removed')");
  });
  it("movimenta estoque com chave idempotente e respeita unknown", () => {
    expect(decide).toContain(":original-return");
    expect(decide).toContain(":substitute-sale");
    expect(decide).toContain("stock_is_unknown");
    expect(decide).toContain("record_stock_movement");
  });
  it("remove_item sem substituto não exige produto substituto", () => {
    expect(decide).toContain("v_sub.substitute_product_id IS NOT NULL");
  });
});

describe("0034 — peso real com gate e estoque", () => {
  const weight = fn("register_order_item_actual_weight");
  it("trava status/pagamento e é idempotente", () => {
    expect(weight).toContain("weight_registration_closed");
    expect(weight).toContain("'duplicate',true");
    expect(weight).toContain("weight-adjust:");
  });
});

describe("0034 — webhook não envenena event_id", () => {
  const evt = fn("record_payment_event");
  it("rejeitado transitório reprocessa; processado continua duplicate", () => {
    expect(evt).toContain("'unknown_charge', 'invalid_signature', 'amount_mismatch'");
    expect(evt).toContain("payment.event.reprocessed");
    expect(evt).toContain("'duplicate', true");
  });
  it("estorno confirmado reverte fidelidade proporcional", () => {
    expect(evt).toContain("loyalty_reverse_order_points");
    expect(fn("request_refund")).toContain("loyalty_reverse_order_points");
  });
});

describe("0034 — outbox fencing e transição duplicate", () => {
  it("ack/fail exigem worker/lease quando informado; stale é duplicate", () => {
    for (const name of ["ack_integration_outbox", "fail_integration_outbox"]) {
      const body = fn(name);
      expect(body).toContain("_worker_id text DEFAULT NULL");
      expect(body).toContain("_lease_attempt integer DEFAULT NULL");
      expect(body).toContain("'stale', true");
    }
    expect(sql).toContain("DROP FUNCTION IF EXISTS public.ack_integration_outbox(uuid, text);");
  });
  it("retry já-aplicado retorna duplicate antes do conflito de versão", () => {
    const t = fn("admin_transition_order");
    expect(t.indexOf("IF _to = v_from THEN")).toBeLessThan(t.indexOf("ops_version_conflict"));
  });
  it("chave status_changed usa ops_version, não epoch", () => {
    const body = fn("integration_enqueue_order_status");
    expect(body).toContain("NEW.ops_version");
    expect(body).not.toContain("extract(epoch");
  });
});

describe("0034 — pickup sem zona e token guest", () => {
  it("place_order pula zona/capacidade na retirada, frete 0", () => {
    const place = fn("place_order");
    expect(place).toContain("nexa.checkout_fulfillment");
    expect(place).toContain("coalesce(fulfillment_type, 'delivery') = 'delivery'");
    expect(place).toContain("WHEN v_pickup THEN 0");
    expect(place).toContain("duplicate_booking");
  });
  it("checkout não exige zona ativa p/ pickup e rotaciona token no duplicate", () => {
    const checkout = fn("place_order_checkout");
    expect(checkout).not.toContain("pickup_unavailable");
    expect(checkout).toContain("guest_token_rotated");
    expect(checkout).toContain("guest_token_revoked_at IS NULL");
    expect(checkout).toContain("existing.checkout_fingerprint = _checkout_fingerprint");
  });
  it("orders.functions emite o token rotacionado no duplicate", () => {
    expect(orders).toContain('r["guest_token_rotated"] === true');
  });
});

describe("0034 — stock_tracking e presencial total zero", () => {
  it("trigger normaliza tracking em UPDATE de stock", () => {
    expect(sql).toContain("BEFORE INSERT OR UPDATE OF stock, stock_tracking");
    expect(sql).toContain("NEW.stock_tracking = OLD.stock_tracking");
  });
  it("manual aceita zero, exige método habilitado, bloqueia cancelado/reembolsado", () => {
    const manual = fn("manual_confirm_presencial");
    expect(manual).toContain("IF amount < 0 THEN");
    expect(manual).toContain("payment_method_disabled");
    expect(manual).toContain("order_refunded");
    expect(sql).toContain("payment_transactions_amount_nonneg");
  });
});
