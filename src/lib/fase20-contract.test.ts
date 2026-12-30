import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Fase 20 — contrato da migration 0011 (estoque, reservas e inventário),
 * sem backend: lê o SQL como texto (mesmo padrão de fase18-contract).
 * A migration NÃO foi aplicada; o que só o banco aplicado prova (RLS de
 * verdade, corrida entre checkouts, trigger disparando) fica para a
 * homologação em ambiente identificado.
 */

const sql = readFileSync("drizzle/migrations/0011_fase20_estoque_reservas_inventario.sql", "utf8");
const stockFunctions = readFileSync("src/lib/stock.functions.ts", "utf8");
const sql0008 = readFileSync("drizzle/migrations/0008_fase17_nexxa_white_label.sql", "utf8");

const SENSITIVE_TABLES = [
  "stock_settings",
  "inventory_balances",
  "stock_lots",
  "stock_reservations",
  "stock_reservation_items",
  "stock_movements",
  "inventory_counts",
  "inventory_count_items",
];

describe("Fase 20 — migration 0011: escopo e não destrutiva", () => {
  it("declara não aplicada e não apaga tabela/coluna nem o estoque legado", () => {
    expect(sql).toContain("migration NÃO aplicada");
    expect(sql).not.toMatch(/DROP TABLE/i);
    expect(sql).not.toMatch(/DROP COLUMN/i);
    expect(sql).not.toMatch(/ALTER TABLE public\.products\s+DROP/i);
    // products.stock / product_variants.stock viram cache, não somem.
    expect(sql).toContain("floor(physical_qty)");
    expect(sql).toContain("COMMENT ON COLUMN public.products.stock IS");
  });

  it("stock_settings singleton com defaults do legado", () => {
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.stock_settings");
    expect(sql).toContain("id boolean PRIMARY KEY DEFAULT true CHECK (id)");
    expect(sql).toContain("unknown_stock_policy IN ('unavailable', 'confirm')");
    expect(sql).toContain("unknown_stock_policy text NOT NULL DEFAULT 'confirm'");
    expect(sql).toContain("reservation_ttl_minutes integer NOT NULL DEFAULT 30");
    expect(sql).toContain("erp_source_of_truth IN ('nexxa', 'nexapdv')");
    expect(sql).toContain("allow_local_adjustments boolean NOT NULL DEFAULT true");
    expect(sql).toContain(
      "INSERT INTO public.stock_settings (id) VALUES (true) ON CONFLICT (id) DO NOTHING",
    );
  });

  it("products.stock_tracking tracked|unknown com backfill stock NULL=unknown", () => {
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS stock_tracking text");
    expect(sql).toContain("CHECK (stock_tracking IN ('tracked', 'unknown'))");
    expect(sql).toContain(
      "SET stock_tracking = CASE WHEN stock IS NULL THEN 'unknown' ELSE 'tracked' END",
    );
    // Backfill só em NULL: rodar de novo não desfaz decisão do admin.
    expect(sql).toContain("WHERE stock_tracking IS NULL");
    expect(sql).toContain("ALTER COLUMN stock_tracking SET DEFAULT 'unknown'");
    expect(sql).toContain("ALTER COLUMN stock_tracking SET NOT NULL");
  });
});

describe("Fase 20 — saldos, lotes, ledger, reservas e inventário", () => {
  it("inventory_balances fracionado, físico NULL=desconhecido, único por coalesce(variant)", () => {
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.inventory_balances");
    expect(sql).toContain("product_id text NOT NULL REFERENCES public.products(id)");
    expect(sql).toContain("variant_id text REFERENCES public.product_variants(id)");
    expect(sql).toContain("store_id uuid REFERENCES public.stores(id)");
    expect(sql).toContain(
      "physical_qty numeric(14,3) CHECK (physical_qty IS NULL OR physical_qty >= 0)",
    );
    expect(sql).toContain(
      "reserved_qty numeric(14,3) NOT NULL DEFAULT 0 CHECK (reserved_qty >= 0)",
    );
    expect(sql).toContain("blocked_qty numeric(14,3) NOT NULL DEFAULT 0 CHECK (blocked_qty >= 0)");
    expect(sql).toContain("min_qty numeric(14,3) NOT NULL DEFAULT 0");
    expect(sql).toContain("version bigint NOT NULL DEFAULT 1");
    expect(sql).toContain("ON public.inventory_balances (product_id, (coalesce(variant_id, '')))");
    // version/updated_at automáticos e variação do próprio produto.
    expect(sql).toContain("NEW.version := OLD.version + 1");
    expect(sql).toContain("RAISE EXCEPTION 'variant_product_mismatch'");
  });

  it("backfill de saldos de produtos e variações sem apagar o cache", () => {
    expect(sql).toContain("p.stock::numeric(14,3)");
    expect(sql).toContain("v.stock::numeric(14,3)");
    expect(sql).toContain("ON CONFLICT (product_id, (coalesce(variant_id, ''))) DO NOTHING");
    // Saldo de abertura auditável, idempotente, sem inventar desconhecido.
    expect(sql).toContain("'fase20-backfill:' || b.product_id");
    expect(sql).toContain("WHERE b.physical_qty IS NOT NULL AND b.physical_qty > 0");
    // Produto/variação novos nascem com saldo.
    expect(sql).toContain("CREATE TRIGGER products_stock_balance AFTER INSERT");
    expect(sql).toContain("CREATE TRIGGER product_variants_stock_balance AFTER INSERT");
  });

  it("stock_lots com validade, status e bloqueio parcial rastreado", () => {
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.stock_lots");
    expect(sql).toContain("lot_code text NOT NULL");
    expect(sql).toContain("expires_on date");
    expect(sql).toContain("status IN ('active', 'expired', 'blocked', 'depleted')");
    expect(sql).toContain("CONSTRAINT stock_lots_blocked_lte_qty CHECK (blocked_qty <= qty)");
    expect(sql).toContain("stock_lots_expiring_idx");
  });

  it("stock_movements auditável e imutável, todos os tipos e deltas", () => {
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.stock_movements");
    for (const type of [
      "entry",
      "exit",
      "sale",
      "reservation",
      "release",
      "cancellation",
      "return",
      "loss",
      "expiry",
      "adjustment",
      "block",
      "unblock",
    ]) {
      expect(sql).toContain(`'${type}'`);
    }
    for (const col of [
      "qty_delta numeric(14,3)",
      "reserved_delta numeric(14,3)",
      "blocked_delta numeric(14,3)",
      "physical_after numeric(14,3)",
      "reason text",
      "origin text NOT NULL DEFAULT 'manual'",
      "actor_id uuid",
      "order_id uuid REFERENCES public.orders(id)",
      "external_ref text",
      "idempotency_key text",
      "metadata jsonb NOT NULL DEFAULT '{}'::jsonb",
    ]) {
      expect(sql).toContain(col);
    }
    expect(sql).toContain("stock_movements_has_delta");
    expect(sql).toContain("CREATE UNIQUE INDEX IF NOT EXISTS stock_movements_idempotency_key");
    expect(sql).toContain("CREATE UNIQUE INDEX IF NOT EXISTS stock_movements_external_ref_key");
    // Imutável para qualquer papel: trigger barra UPDATE e DELETE.
    expect(sql).toContain("RAISE EXCEPTION 'stock_movements_immutable'");
    expect(sql).toContain("CREATE TRIGGER stock_movements_immutable BEFORE UPDATE OR DELETE");
  });

  it("reservas active/consumed/released/expired com TTL e itens", () => {
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.stock_reservations");
    expect(sql).toContain("status IN ('active', 'consumed', 'released', 'expired')");
    expect(sql).toContain("expires_at timestamptz NOT NULL");
    expect(sql).toContain("CONSTRAINT stock_reservations_idempotency_key UNIQUE (idempotency_key)");
    // Uma reserva ativa por checkout (duplo clique não reserva 2x).
    expect(sql).toContain("stock_reservations_checkout_active_key");
    expect(sql).toContain("WHERE checkout_key IS NOT NULL AND status = 'active'");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.stock_reservation_items");
    expect(sql).toContain("qty numeric(14,3) NOT NULL CHECK (qty > 0)");
    expect(sql).toContain("unknown_stock_confirmed boolean NOT NULL DEFAULT false");
  });

  it("inventário com esperado, contado e divergência gerada", () => {
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.inventory_counts");
    expect(sql).toContain("status IN ('draft', 'in_progress', 'completed', 'cancelled')");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.inventory_count_items");
    expect(sql).toContain("expected_qty numeric(14,3)");
    expect(sql).toContain(
      "counted_qty numeric(14,3) CHECK (counted_qty IS NULL OR counted_qty >= 0)",
    );
    expect(sql).toContain("GENERATED ALWAYS AS (counted_qty - expected_qty) STORED");
  });
});

describe("Fase 20 — RLS admin-only e grants mínimos", () => {
  it("toda tabela sensível: RLS ligada, sem grant para anon, policy admin", () => {
    for (const table of SENSITIVE_TABLES) {
      expect(sql).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY`);
      expect(sql).not.toMatch(new RegExp(`GRANT[^;]*ON public\\.${table}[^;]*TO anon`));
      expect(sql).toMatch(
        new RegExp(
          `CREATE POLICY "[^"]+" ON public\\.${table}[\\s\\S]{0,200}?has_role\\(\\(select auth\\.uid\\(\\)\\), 'admin'\\)`,
        ),
      );
    }
    expect(sql).toContain("REVOKE ALL ON public.stock_settings FROM PUBLIC, anon");
    expect(sql).toContain("REVOKE ALL ON public.inventory_balances FROM PUBLIC, anon");
    expect(sql).toContain("REVOKE ALL ON public.stock_movements FROM PUBLIC, anon");
  });

  it("saldo, reserva e ledger não têm escrita direta para authenticated", () => {
    // Só SELECT: escrita é pelas RPCs SECURITY DEFINER com movement.
    expect(sql).toContain("GRANT SELECT ON public.inventory_balances TO authenticated");
    expect(sql).not.toMatch(
      /GRANT (INSERT|UPDATE|DELETE)[^;]*ON public\.inventory_balances TO authenticated/,
    );
    expect(sql).toContain("GRANT SELECT ON public.stock_movements TO authenticated");
    expect(sql).not.toMatch(
      /GRANT (INSERT|UPDATE|DELETE)[^;]*ON public\.stock_movements TO authenticated/,
    );
    expect(sql).toContain(
      "GRANT SELECT ON public.stock_reservations, public.stock_reservation_items TO authenticated",
    );
    expect(sql).not.toMatch(
      /GRANT (INSERT|UPDATE|DELETE)[^;]*ON public\.stock_reservations[^;]*TO authenticated/,
    );
  });

  it("triggers de updated_at nas tabelas editáveis", () => {
    for (const trigger of [
      "stock_settings_updated_at",
      "stock_lots_updated_at",
      "stock_reservations_updated_at",
      "inventory_counts_updated_at",
      "inventory_count_items_updated_at",
    ]) {
      expect(sql).toContain(`CREATE TRIGGER ${trigger} BEFORE UPDATE`);
    }
  });
});

describe("Fase 20 — RPCs: assinaturas e travas", () => {
  it("assinaturas exatas das RPCs da fase", () => {
    expect(sql).toContain(
      "CREATE OR REPLACE FUNCTION public.stock_available(\n  _product_id text, _variant_id text DEFAULT NULL)",
    );
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.expire_stock_reservations()");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.expire_stock_lots()");
    expect(sql).toContain(
      "CREATE OR REPLACE FUNCTION public.reserve_stock(\n  _items jsonb, _idempotency_key text,\n  _ttl_minutes integer DEFAULT NULL, _checkout_key text DEFAULT NULL)",
    );
    expect(sql).toContain(
      "CREATE OR REPLACE FUNCTION public.release_stock_reservation(\n  _reservation_id uuid, _reason text DEFAULT NULL)",
    );
    expect(sql).toContain(
      "CREATE OR REPLACE FUNCTION public.consume_stock_reservation(\n  _reservation_id uuid, _order_id uuid)",
    );
    expect(sql).toContain(
      "CREATE OR REPLACE FUNCTION public.adjust_stock(\n  _product_id text, _variant_id text, _qty_delta numeric, _reason text,\n  _idempotency_key text DEFAULT NULL, _origin text DEFAULT 'manual',\n  _movement_type text DEFAULT 'adjustment')",
    );
    expect(sql).toContain(
      "CREATE OR REPLACE FUNCTION public.record_external_stock_movement(\n  _product_id text, _variant_id text, _movement_type text, _qty_delta numeric,\n  _external_ref text, _reason text DEFAULT NULL,\n  _metadata jsonb DEFAULT '{}'::jsonb)",
    );
    expect(sql).toContain(
      "CREATE OR REPLACE FUNCTION public.authorize_stock_return(\n  _order_id uuid, _order_item_id uuid, _qty numeric, _reason text,\n  _idempotency_key text DEFAULT NULL, _restock boolean DEFAULT true,\n  _condition text DEFAULT NULL)",
    );
  });

  it("toda RPC é SECURITY DEFINER com search_path fixo", () => {
    const defs = sql.match(/CREATE OR REPLACE FUNCTION public\.\w+/g) ?? [];
    const definers = sql.match(/SECURITY DEFINER SET search_path = public/g) ?? [];
    // Helpers de trigger não são definer; as RPCs e helpers de saldo são.
    expect(defs.length).toBeGreaterThanOrEqual(20);
    expect(definers.length).toBeGreaterThanOrEqual(15);
    for (const fn of [
      "stock_available",
      "expire_stock_reservations",
      "expire_stock_lots",
      "reserve_stock",
      "release_stock_reservation",
      "consume_stock_reservation",
      "adjust_stock",
      "record_external_stock_movement",
      "authorize_stock_return",
      "place_order",
    ]) {
      const body = sql.split(`FUNCTION public.${fn}(`)[1] ?? "";
      expect(body.slice(0, 600)).toContain("SECURITY DEFINER SET search_path = public");
    }
  });

  it("disponível = físico − reservado − bloqueado − lote vencido, NULL se desconhecido", () => {
    expect(sql).toContain("greatest(_physical - _reserved - _blocked");
    expect(sql).toContain("stock_expired_lot_pending_qty(_product_id, _variant_id)");
    expect(sql).toContain("expires_on < current_date");
    expect(sql).toContain("stock_is_unknown");
  });

  it("reserve_stock: idempotente, checkout, TTL, policy e sem efeito parcial", () => {
    expect(sql).toContain("PERFORM public.expire_stock_reservations()");
    expect(sql).toContain("WHERE idempotency_key = _idempotency_key");
    expect(sql).toContain("WHERE checkout_key = _checkout_key AND status = 'active'");
    expect(sql).toContain("ttl := coalesce(_ttl_minutes, cfg.reservation_ttl_minutes)");
    expect(sql).toContain("'unknown_stock_unavailable'");
    expect(sql).toContain("'unknown_stock_confirmation_required'");
    expect(sql).toContain("unknown_stock_confirmed");
    expect(sql).toContain("'out_of_stock', 'available', avail");
    // Validação completa antes do INSERT da reserva.
    expect(sql.indexOf("jsonb_array_length(problems) > 0")).toBeLessThan(
      sql.indexOf("INSERT INTO public.stock_reservations\n    (status, idempotency_key"),
    );
    expect(sql).toContain("SET reserved_qty = reserved_qty + it.qty");
  });

  it("locks FOR UPDATE ordenados (reservas, saldos, produtos)", () => {
    expect(sql).toContain("ORDER BY bal.product_id, coalesce(bal.variant_id, '') FOR UPDATE");
    expect(sql).toContain("ORDER BY id FOR UPDATE");
    expect(sql).toContain("FOR UPDATE SKIP LOCKED");
  });

  it("expiração de reserva e lote é idempotente por movement", () => {
    expect(sql).toContain("'reservation-expire:' || r.id || ':' || it.id");
    expect(sql).toContain(
      "SET status = 'expired', released_at = now(), release_reason = 'ttl_expired'",
    );
    expect(sql).toContain("'lot-expiry:' || lot.id");
    expect(sql).toContain("SET blocked_qty = blocked_qty + to_block");
  });

  it("release/consume: duplicate sem efeito, consumida não libera nem reconsome", () => {
    expect(sql).toContain("'reservation_already_consumed'");
    expect(sql).toContain("'reservation_expired'");
    expect(sql).toContain("'reservation-consume:' || res.id || ':' || it.id");
    expect(sql).toContain("'reservation-release:' || res.id || ':' || it.id");
  });

  it("adjust_stock só admin, com motivo, bloqueado sem ajuste local", () => {
    const body = sql.split("FUNCTION public.adjust_stock(")[1] ?? "";
    expect(body.slice(0, 1200)).toContain(
      "IF NOT public.has_role(auth.uid(), 'admin') THEN RAISE EXCEPTION 'forbidden'",
    );
    expect(body).toContain("RAISE EXCEPTION 'reason_required'");
    expect(body).toContain("RAISE EXCEPTION 'local_adjustments_disabled'");
    expect(body).toContain("RAISE EXCEPTION 'unknown_stock_adjustment'");
    expect(body).toContain("RAISE EXCEPTION 'insufficient_stock'");
  });

  it("adjust_stock grava _movement_type real com sinal coerente, sem overload antigo", () => {
    // Drop da assinatura antiga ANTES do CREATE da nova (PostgREST ambíguo).
    const drop = sql.indexOf(
      "DROP FUNCTION IF EXISTS public.adjust_stock(text, text, numeric, text, text, text);",
    );
    expect(drop).toBeGreaterThan(-1);
    expect(drop).toBeLessThan(sql.indexOf("CREATE OR REPLACE FUNCTION public.adjust_stock("));
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.adjust_stock(text, text, numeric, text, text, text, text)",
    );
    const body = sql.split("FUNCTION public.adjust_stock(")[1] ?? "";
    expect(body).toContain(
      "movement_type NOT IN ('entry', 'exit', 'loss', 'expiry', 'adjustment')",
    );
    expect(body).toContain("RAISE EXCEPTION 'invalid_movement_type'");
    expect(body).toContain("movement_type = 'entry' AND _qty_delta < 0");
    expect(body).toContain("movement_type IN ('exit', 'loss', 'expiry') AND _qty_delta > 0");
    expect(body).toContain("RAISE EXCEPTION 'movement_sign_mismatch'");
    // O ledger recebe o tipo real, não 'adjustment' fixo.
    expect(body).toContain("_product_id, _variant_id, b.store_id, movement_type,");
    expect(body).not.toContain("_product_id, _variant_id, b.store_id, 'adjustment',");
  });

  it("movimento externo: só service_role, só ERP nexapdv, idempotente por external_ref", () => {
    const body = sql.split("FUNCTION public.record_external_stock_movement(")[1] ?? "";
    expect(body.slice(0, 900)).toContain("auth.role()");
    expect(body.slice(0, 900)).toContain("'service_role'");
    expect(body).toContain("cfg.erp_source_of_truth <> 'nexapdv'");
    expect(body).toContain("'erp_source_not_nexapdv'");
    expect(body).toContain("WHERE external_ref = _external_ref");
    expect(body).toContain("'payload_mismatch'");
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.record_external_stock_movement(\n  text, text, text, numeric, text, text, jsonb) FROM PUBLIC, anon, authenticated",
    );
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.record_external_stock_movement(\n  text, text, text, numeric, text, text, jsonb) TO service_role",
    );
  });

  it("devolução só admin e só pedido entregue, com teto do entregue", () => {
    const body = sql.split("FUNCTION public.authorize_stock_return(")[1] ?? "";
    expect(body.slice(0, 900)).toContain(
      "IF NOT public.has_role(auth.uid(), 'admin') THEN RAISE EXCEPTION 'forbidden'",
    );
    expect(body).toContain("IF o.status <> 'delivered' THEN RAISE EXCEPTION 'order_not_delivered'");
    expect(body).toContain("RAISE EXCEPTION 'return_qty_exceeded'");
    expect(body).toContain("WHERE movement_type = 'return' AND order_item_id = _order_item_id");
  });

  it("devolução sem retorno: qty_delta=0, metadata e teto contam o descarte", () => {
    const drop = sql.indexOf(
      "DROP FUNCTION IF EXISTS public.authorize_stock_return(uuid, uuid, numeric, text, text);",
    );
    expect(drop).toBeGreaterThan(-1);
    expect(drop).toBeLessThan(
      sql.indexOf("CREATE OR REPLACE FUNCTION public.authorize_stock_return("),
    );
    expect(sql).toContain("uuid, uuid, numeric, text, text, boolean, text) TO authenticated");
    // Constraint abre a única exceção de delta zero: return sem retorno.
    expect(sql).toContain("movement_type = 'return' AND qty_delta = 0");
    expect(sql).toContain("metadata->>'restock' = 'false'");
    expect(sql).toContain("DROP CONSTRAINT IF EXISTS stock_movements_has_delta");
    const body = sql.split("FUNCTION public.authorize_stock_return(")[1] ?? "";
    expect(body).toContain("RAISE EXCEPTION 'invalid_return_condition'");
    // Sem retorno não soma no físico nem sincroniza cache.
    expect(body).toContain("IF restock");
    expect(body).toContain("CASE WHEN restock THEN _qty ELSE 0 END");
    expect(body).toContain("'restock', restock, 'condition', condition,");
    expect(body).toContain("'returned_qty', _qty");
    // Teto soma o returned_qty da metadata quando restock=false.
    expect(body).toContain("coalesce((metadata->>'returned_qty')::numeric, 0)");
  });
});

describe("Fase 20 — place_order sobre o ledger", () => {
  const signature =
    "_idempotency_key uuid, _user_id uuid, _customer_name text, _customer_phone text,\n  _cep text, _delivery_address text, _delivery_date date, _delivery_slot text,\n  _payment_method text, _notes text, _items jsonb";

  it("mesma assinatura da 0008, só service_role", () => {
    expect(sql0008).toContain(signature);
    expect(sql).toContain(signature);
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.place_order(uuid, uuid, text, text, text, text, date, text, text, text, jsonb) FROM PUBLIC, anon, authenticated",
    );
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.place_order(uuid, uuid, text, text, text, text, date, text, text, text, jsonb) TO service_role",
    );
  });

  it("expira reservas, valida disponível/policy e falha sem efeitos", () => {
    const body = sql.split("FUNCTION public.place_order(")[1] ?? "";
    expect(body).toContain("PERFORM public.expire_stock_reservations()");
    expect(body).toContain("'unknown_stock_unavailable'");
    expect(body).toContain("'unknown_stock_confirmation_required'");
    expect(body).toContain("'out_of_stock', 'available', avail");
    // Problems retornam antes de inserir pedido/reserva/baixa.
    expect(body.indexOf("'error', 'items', 'problems', problems")).toBeLessThan(
      body.indexOf("INSERT INTO public.orders"),
    );
    // Peso baixa fracionado em kg.
    expect(body).toContain("/ 1000.0");
  });

  it("linha direta cria reserva consumed vinculada e baixa uma vez com cache floor", () => {
    const body = sql.split("FUNCTION public.place_order(")[1] ?? "";
    expect(body).toContain("'place-order:' || _idempotency_key::text");
    expect(body).toContain("'consumed'");
    expect(body).toContain("'place-order-sale:' || new_order.id");
    expect(body).toContain("PERFORM public.sync_stock_cache(agg.pid, agg.vid, b.physical_qty)");
    expect(sql).toContain("SET stock = floor(_physical)::integer");
    expect(sql).toContain("AND stock_tracking = 'tracked'");
    // A baixa antiga direta no cache não existe mais.
    expect(body).not.toContain("SET stock = vr.stock - q.qty");
    expect(body).not.toContain("SET stock = pr.stock - q.qty");
  });

  it("item com reservation_id consome a reserva ativa sem baixa dupla", () => {
    const body = sql.split("FUNCTION public.place_order(")[1] ?? "";
    expect(body).toContain("nullif(x->>'reservation_id', '')::uuid");
    expect(body).toContain("'reservation_mismatch'");
    expect(body).toContain("'reservation_not_active'");
    expect(body).toContain(
      "consume_result := public.consume_stock_reservation(agg.reservation_id, new_order.id)",
    );
    expect(body).toContain("RAISE EXCEPTION 'reservation_consume_failed:%'");
    // Linhas reservadas ficam fora da validação de disponível direto.
    expect(body).toContain("WHERE nullif(x->>'reservation_id', '') IS NULL");
  });
});

describe("Fase 20 — cancelamento devolve uma vez", () => {
  it("trigger em orders: ativa libera, consumida devolve, entregue barra", () => {
    expect(sql).toContain(
      "CREATE TRIGGER orders_stock_cancellation AFTER UPDATE OF status ON public.orders",
    );
    expect(sql).toContain("RAISE EXCEPTION 'delivered_order_cannot_be_cancelled'");
    expect(sql).toContain("IF NEW.status <> 'cancelled' OR OLD.status = 'cancelled'");
    expect(sql).toContain("status IN ('active', 'consumed')");
    expect(sql).toContain("'order-cancel:' || NEW.id || ':' || it.id");
    expect(sql).toContain("SET physical_qty = physical_qty + it.qty");
    expect(sql).toContain("SET reserved_qty = reserved_qty - actual");
    expect(sql).toContain("release_reason = 'order_cancelled'");
  });
});

describe("Fase 20 — server functions: reserva do dono, tipo real, devolução", () => {
  it("reserva/liberação exigem login e rodam via service_role só no servidor", () => {
    expect(stockFunctions).toContain(
      'const { supabaseAdmin } = await import("@/integrations/supabase/client.server");',
    );
    // Nunca import no topo: *.functions.ts vai ao bundle do cliente.
    expect(stockFunctions).not.toMatch(/^import[^\n]*client\.server/m);
    const reserve = stockFunctions.split("export const reserveStock")[1] ?? "";
    expect(reserve.slice(0, 400)).toContain(".middleware([requireSupabaseAuth])");
    expect(reserve).toContain("if (!context.userId)");
    expect(reserve).toContain("await loadSupabaseAdmin()");
    const release = stockFunctions.split("export const releaseStockReservation")[1] ?? "";
    expect(release.slice(0, 400)).toContain(".middleware([requireSupabaseAuth])");
    expect(release).toContain("if (!context.userId)");
    expect(release).toContain("await loadSupabaseAdmin()");
  });

  it("checkout_key e idempotência nascem com prefixo do user id", () => {
    expect(stockFunctions).toContain("const prefix = `${userId}:`;");
    const reserve = stockFunctions.split("export const reserveStock")[1] ?? "";
    expect(reserve).toContain("scopedUserKey(\n      context.userId,");
    expect(reserve).toContain(
      "_idempotency_key: await scopedUserKey(context.userId, data.idempotency_key)",
    );
    expect(reserve).toContain("_checkout_key: checkoutKey");
  });

  it("release só libera reserva do próprio dono; admin continua", () => {
    const release = stockFunctions.split("export const releaseStockReservation")[1] ?? "";
    expect(release).toContain("const admin = await isAdmin(context.supabase, context.userId);");
    expect(release).toContain("reservation.user_id === context.userId");
    expect(release).toContain("reservation.checkout_key?.startsWith(`${context.userId}:`)");
    expect(release).toContain(
      'if (!reservation || !ownsReservation) throw new Error("Reserva não encontrada.");',
    );
    // A RPC de liberação roda no cliente service_role, não no do usuário.
    expect(release).toContain('adminDb,\n      "release",\n      "release_stock_reservation"');
  });

  it("ajuste passa _movement_type real, sem prefixo no motivo", () => {
    expect(stockFunctions).toContain('_movement_type: input.movement_type ?? "adjustment"');
    expect(stockFunctions).not.toContain("ADJUST_TYPE_PREFIX");
    expect(stockFunctions).not.toContain("Entrada: ${data.reason}");
    const adjust = stockFunctions.split("export const adjustStock")[1] ?? "";
    expect(adjust).toContain("movement_type: type as");
    expect(adjust).toContain("reason: data.reason");
  });

  it("devolução aceita restock=false e passa _restock/_condition à RPC", () => {
    expect(stockFunctions).not.toContain("ainda não é suportada pelo banco");
    const ret = stockFunctions.split("export const authorizeStockReturn")[1] ?? "";
    expect(ret).toContain('await assertPermission(db, context.userId, "stock.approve");');
    expect(ret).toContain("_restock: restock,");
    expect(ret).toContain("_condition: condition,");
  });
});
