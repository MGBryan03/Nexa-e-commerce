import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Fase 27 — contrato da migration 0018 + server functions, sem backend:
 * lê SQL/TS como texto (padrão fase26-contract). A migration NÃO foi
 * aplicada; RLS real, lock sob concorrência e isolamento entre
 * entregadores só a homologação em ambiente identificado prova.
 */

const sql = readFileSync("drizzle/migrations/0018_fase27_logistica.sql", "utf8");
const functions = readFileSync("src/lib/logistics.functions.ts", "utf8");
const delivery = readFileSync("src/lib/delivery.ts", "utf8");

const ADMIN_RPCS = [
  "admin_upsert_courier",
  "admin_assign_delivery",
  "admin_unassign_delivery",
  "admin_reorder_route",
  "admin_set_delivery_proof_code",
  "admin_confirm_delivery_manual",
];
const COURIER_RPCS = [
  "courier_my_deliveries",
  "courier_start_delivery",
  "courier_report_occurrence",
  "courier_confirm_delivery",
];

function sqlFunction(name: string): string {
  const start = sql.indexOf(`FUNCTION public.${name}(`);
  expect(start, `função ${name} existe`).toBeGreaterThan(-1);
  const ends = [sql.indexOf("\nEND $$;", start), sql.indexOf("\n$$;", start)].filter((i) => i > -1);
  return sql.slice(start, Math.min(...ends));
}

describe("migration 0018", () => {
  it("cria couriers/atribuições/eventos com RLS e uma ativa por pedido", () => {
    for (const table of ["couriers", "delivery_assignments", "delivery_events"]) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS public.${table}`);
      expect(sql).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY`);
    }
    expect(sql).toContain("delivery_assignments_active_order_key");
    expect(sql).toContain("WHERE status IN ('assigned', 'out_for_delivery')");
    expect(sql).toContain("delivery_events_immutable_guard");
  });

  it("regiões ativas não se sobrepõem e faixa ganha insert/delete admin", () => {
    expect(sql).toContain("delivery_zone_overlap");
    expect(sql).toContain("GRANT INSERT, DELETE ON public.delivery_slots TO authenticated");
  });

  it("RPCs admin exigem admin dentro da função", () => {
    for (const rpc of ADMIN_RPCS) {
      expect(sqlFunction(rpc)).toContain("has_role(auth.uid(), 'admin')");
      expect(sql).toContain(`GRANT EXECUTE ON FUNCTION public.${rpc}(`);
    }
  });

  it("RPCs do entregador resolvem o próprio cadastro ativo", () => {
    for (const rpc of COURIER_RPCS) {
      expect(sqlFunction(rpc)).toContain("current_courier_id()");
    }
    // Isolamento: nenhuma policy dá SELECT de orders ao entregador.
    expect(sql).not.toMatch(/CREATE POLICY[^;]*ON public\.orders[^;]*courier/i);
    expect(sqlFunction("courier_my_deliveries")).toContain("a.courier_id = v_courier");
    expect(sqlFunction("courier_my_deliveries")).not.toContain("internal_notes");
  });

  it("código de recebimento só com hash, validade e limite de tentativas", () => {
    expect(sql).toContain("delivery_proof_code_hash");
    expect(sql).not.toContain("_code_plain");
    expect(sqlFunction("courier_confirm_delivery")).toContain("proof_code_locked");
    expect(sqlFunction("courier_confirm_delivery")).toContain("delivery_proof_attempts + 1");
    expect(sqlFunction("admin_confirm_delivery_manual")).toContain("manual_override");
  });

  it("cancelamento do pedido encerra atribuição ativa", () => {
    expect(sql).toContain("orders_delivery_cancel_guard");
    expect(sql).toContain("assignment_cancelled");
  });

  it("não inventa GPS/distância/tempo nem região demonstrativa", () => {
    expect(sql.toLowerCase()).not.toContain("latitude");
    expect(sql.toLowerCase()).not.toContain("longitude");
    expect(delivery).toContain("zones: []");
    expect(delivery).not.toContain("Grande São Paulo");
  });
});

describe("server functions", () => {
  it("fallback honesto sem a migration", () => {
    expect(functions).toContain("LOGISTICS_MIGRATION_MESSAGE");
    expect(functions).toContain("migration_applied");
  });

  it("código gerado no servidor, hash com order_id, mostrado uma vez", () => {
    expect(functions).toContain("nexxa-delivery-proof:");
    expect(functions).toContain("admin_set_delivery_proof_code");
    expect(functions).toContain("notifiedCustomer");
  });

  it("configuração legada continua editável sem a 0018", () => {
    expect(functions).toContain("saveDeliveryZone");
    expect(functions).toContain("validateZone(data, others)");
    expect(functions).toContain("validateSlot(data)");
  });
});
