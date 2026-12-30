import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Fase 21 (unidade B) — contrato da migration 0012 + server functions,
 * sem backend: lê o SQL/TS como texto (mesmo padrão de fase20-contract).
 * A migration NÃO foi aplicada; o que só o banco aplicado prova (RLS de
 * verdade, SKIP LOCKED sob concorrência, trigger disparando) fica para
 * a homologação em ambiente identificado, depois da 0011.
 */

const sql = readFileSync("drizzle/migrations/0012_fase21_integracao_erp_pdv.sql", "utf8");
const functions = readFileSync("src/lib/integration.functions.ts", "utf8");
const schemas = readFileSync("src/lib/integration-schemas.ts", "utf8");
const admin = readFileSync("src/lib/admin.functions.ts", "utf8");

const TABLES = [
  "integration_connections",
  "integration_entity_links",
  "integration_outbox",
  "integration_inbox",
  "integration_logs",
  "integration_reconciliation_runs",
  "integration_reconciliation_divergences",
];

describe("Fase 21 — migration 0012: escopo e não destrutiva", () => {
  it("declara não aplicada, ordem depois da 0011 e não apaga nada", () => {
    expect(sql).toContain("migration NÃO aplicada");
    expect(sql).toContain("aplicar DEPOIS da 0011");
    expect(sql).not.toMatch(/DROP TABLE/i);
    expect(sql).not.toMatch(/DROP COLUMN/i);
    for (const table of TABLES) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS public.${table}`);
      expect(sql).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY`);
    }
  });

  it("conexão nasce disconnected; connected exige os três portões", () => {
    expect(sql).toContain("provider IN ('sip', 'nexapdv', 'generic_erp', 'generic_pdv')");
    expect(sql).toContain("adapter IN ('rest', 'webhook', 'file', 'local_agent')");
    expect(sql).toContain("status text NOT NULL DEFAULT 'disconnected'");
    expect(sql).toContain("CHECK (status IN ('disconnected', 'configured', 'homologation',");
    expect(sql).toContain(
      "CONSTRAINT integration_connections_connected_requires_homologation CHECK (",
    );
    expect(sql).toContain(
      "OR (homologated_at IS NOT NULL AND docs_received AND credentials_configured))",
    );
    expect(sql).toContain("last_sync_at timestamptz");
    expect(sql).toContain("last_error text");
  });

  it("secret_ref é só o nome; config/payload/log sem chave de segredo", () => {
    expect(sql).toContain("secret_ref ~ '^[A-Z][A-Z0-9_]{2,127}$'");
    expect(sql).toContain("integration_jsonb_has_secret_keys");
    expect(sql).toContain("NOT public.integration_jsonb_has_secret_keys(config)");
    expect(sql).toContain("NOT public.integration_jsonb_has_secret_keys(payload)");
    expect(sql).toContain("NOT public.integration_jsonb_has_secret_keys(details)");
    // Nenhuma coluna para guardar valor de segredo.
    expect(sql).not.toMatch(/^\s+(api_key|password|secret_value|access_token)\s+text/m);
  });

  it("authority jsonb por domínio com valores fechados", () => {
    expect(sql).toContain("integration_authority_is_valid(authority)");
    expect(sql).toContain("k NOT IN ('catalog', 'price', 'promo', 'stock', 'orders')");
    expect(sql).toContain("v NOT IN ('nexxa', 'erp', 'shared')");
    expect(sql).toContain("coalesce(_authority ->> _domain, 'nexxa')");
  });

  it("vínculos: local/external únicos por conexão, sku/ean de casamento", () => {
    expect(sql).toContain("UNIQUE (connection_id, entity_type, local_id)");
    expect(sql).toContain("integration_entity_links_external_key");
    expect(sql).toContain("last_synced_version bigint NOT NULL DEFAULT 0");
    expect(sql).toContain("last_synced_hash text");
    expect(sql).toContain("ean ~ '^[0-9]{8,14}$'");
  });

  it("outbox/inbox idempotentes com fila completa de status", () => {
    for (const status of [
      "pending",
      "processing",
      "sent",
      "acked",
      "retry",
      "dead_letter",
      "duplicate",
      "stale",
    ]) {
      expect(sql).toContain(`'${status}'`);
    }
    expect(sql).toContain("event_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid()");
    expect(sql).toContain("UNIQUE (connection_id, idempotency_key)");
    expect(sql).toContain("UNIQUE (connection_id, event_id)");
    expect(sql).toContain("sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE");
    expect(sql).toContain("attempts integer NOT NULL DEFAULT 0");
    expect(sql).toContain("next_attempt_at timestamptz NOT NULL DEFAULT now()");
    expect(sql).toContain("payload jsonb NOT NULL DEFAULT '{}'::jsonb");
  });

  it("RLS: admin lê/configura, fila e log só por RPC/service, nada p/ anon", () => {
    expect(sql).toContain("GRANT SELECT, INSERT, UPDATE, DELETE ON public.integration_connections");
    expect(sql).toContain("GRANT SELECT ON public.integration_outbox, public.integration_inbox");
    expect(sql).toContain("GRANT SELECT ON public.integration_logs TO authenticated");
    expect(sql).toContain("has_role((select auth.uid()), 'admin')");
    expect(sql).not.toMatch(/GRANT[^;]*TO anon/);
    expect(sql).not.toMatch(/CREATE POLICY[^;]*TO anon/);
  });
});

describe("Fase 21 — RPCs de fila", () => {
  it("enqueue idempotente devolve duplicate/payload_mismatch sem duplicar", () => {
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.enqueue_integration_event(");
    expect(sql).toContain("ON CONFLICT DO NOTHING");
    expect(sql).toContain("'duplicate', true");
    expect(sql).toContain("'payload_mismatch', row_out.payload_hash IS DISTINCT FROM hash");
    expect(sql).toContain("assert_integration_service()");
  });

  it("claim usa SKIP LOCKED, respeita retry/lock vencido e ordem por entidade", () => {
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.claim_integration_outbox(");
    expect(sql).toContain("FOR UPDATE SKIP LOCKED");
    expect(sql).toContain("c.next_attempt_at <= now()");
    expect(sql).toContain("earlier.sequence < c.sequence");
    expect(sql).toContain("attempts = o.attempts + 1");
  });

  it("ack grava vínculo; fail tem backoff exponencial e DLQ", () => {
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.ack_integration_outbox(");
    expect(sql).toContain("ON CONFLICT (connection_id, entity_type, local_id) DO UPDATE");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.fail_integration_outbox(");
    expect(sql).toContain("integration_backoff_seconds");
    expect(sql).toContain("least(3600, (30 * power(2,");
    expect(sql).toContain("row_out.attempts >= row_out.max_attempts");
    expect(sql).toContain("'dead_letter'");
  });

  it("requeue manual é admin/service, auditado e não ressuscita acked", () => {
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.requeue_integration_outbox(");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.requeue_integration_inbox(");
    expect(sql).toContain("assert_integration_operator()");
    expect(sql).toContain("'already_acked'");
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.requeue_integration_outbox(uuid, text)",
    );
    expect(sql).toContain("TO authenticated, service_role");
  });

  it("inbox tolera duplicado e fora de ordem (stale = ack sem efeito)", () => {
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.record_integration_inbox(");
    expect(sql).toContain("Evento de entrada duplicado ignorado (replay).");
    expect(sql).toContain("Evento de entrada fora de ordem ignorado");
    expect(sql).toContain("CASE WHEN stale THEN 'stale' ELSE 'pending' END");
    expect(sql).toContain("last_synced_version");
  });

  it("estoque inbound delega ao ledger da Fase 20 via external_ref", () => {
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.apply_integration_stock_movement(");
    expect(sql).toContain("public.record_external_stock_movement(");
    expect(sql).toContain("'integration:' || _connection_id::text || ':' || _event_id::text");
    expect(sql).toContain("'link_not_found'");
    // Nunca escreve saldo direto nesta migration.
    expect(sql).not.toMatch(/UPDATE public\.inventory_balances/);
    expect(sql).not.toMatch(/INSERT INTO public\.stock_movements/);
  });

  it("reconciliação registra run e divergências calculáveis, sem inventar snapshot", () => {
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.start_integration_reconciliation(");
    for (const type of [
      "missing_link",
      "missing_local",
      "missing_external",
      "duplicate_link",
      "sku_mismatch",
      "ean_mismatch",
    ]) {
      expect(sql).toContain(`'${type}'`);
    }
    expect(sql).toContain("'external_snapshot_received', false");
  });
});

describe("Fase 21 — triggers de pedido/produto", () => {
  it("pedido: created deferido (itens existem), status, cancelled, returned", () => {
    expect(sql).toContain("CREATE CONSTRAINT TRIGGER orders_integration_created");
    expect(sql).toContain("DEFERRABLE INITIALLY DEFERRED");
    expect(sql).toContain("'order.created'");
    expect(sql).toContain("'order.status_changed'");
    expect(sql).toContain("'order.cancelled'");
    expect(sql).toContain("'order.returned'");
    // Devolução só com a tabela da 0011 presente.
    expect(sql).toContain("to_regclass('public.stock_movements') IS NOT NULL");
  });

  it("payload de pedido sem PII e totais em centavos", () => {
    expect(sql).toContain("'total_cents', round(o.total * 100)::bigint");
    expect(sql).toContain("'unit_price_cents', round(i.unit_price * 100)::bigint");
    const payloadFn = sql.slice(
      sql.indexOf("integration_order_payload("),
      sql.indexOf("integration_enqueue_order_created("),
    );
    for (const pii of [
      "customer_name",
      "customer_phone",
      "delivery_address",
      "o.notes",
      "o.user_id",
      "internal_notes",
    ]) {
      expect(payloadFn).not.toContain(pii);
    }
  });

  it("produto: price/stock/catalog só com conexão e authority local/shared", () => {
    expect(sql).toContain("'product.price_changed'");
    expect(sql).toContain("'product.stock_changed'");
    expect(sql).toContain("'product.catalog_changed'");
    expect(sql).toContain("status <> 'disconnected'");
    expect(sql).toContain("= 'erp' THEN");
    expect(sql).toContain("'price_cents', round(NEW.price * 100)::bigint");
    // Custo nunca entra no payload (só é citado no comentário da fase).
    const productFn = sql.slice(sql.indexOf("integration_enqueue_product_change("));
    expect(productFn).not.toContain("product_costs");
  });
});

describe("Fase 21 — server functions e admin", () => {
  it("overview honesto: migration ausente e não conectado são estados", () => {
    expect(functions).toContain("export const getIntegrationOverview");
    expect(functions).toContain("migration_applied: false");
    expect(functions).toContain('status: "migration_missing"');
    expect(functions).toContain("connected: false");
    expect(functions).toContain("INTEGRATION_MIGRATION_MESSAGE");
    expect(schemas).toContain("migration 0012 (ainda não aplicada neste ambiente)");
  });

  it("saveConnection nunca ativa connected sem portões e preserva estado", () => {
    expect(functions).toContain("export const saveIntegrationConnection");
    expect(functions).toContain("connectionReadiness(merged).length");
    expect(functions).toContain("salvar configuração não");
    expect(schemas).toContain("secretRefSchema");
  });

  it("listagens, requeue, reconciliação e diagnóstico sem ping inventado", () => {
    for (const fn of [
      "listIntegrationQueue",
      "listIntegrationLogs",
      "listIntegrationLinks",
      "listIntegrationDivergences",
      "requeueIntegrationEvent",
      "startIntegrationReconciliation",
      "getIntegrationDiagnostic",
    ]) {
      expect(functions).toContain(`export const ${fn}`);
    }
    expect(functions).toContain('live_probe: "not_performed"');
    expect(functions).toContain("requireSupabaseAuth");
    expect(functions).toContain('assertPermission(db, context.userId, "integrations.view")');
    expect(functions).toContain('assertPermission(db, context.userId, "integrations.edit")');
    expect(functions).not.toContain("await assertAdmin(");
    // Painel não usa service role.
    expect(functions).not.toContain("supabaseAdmin");
    expect(functions).not.toContain("SERVICE_ROLE");
  });

  it("admin bloqueia edição de preço/promo com authority ERP", () => {
    expect(admin).toContain("assertErpAuthorityAllowsPriceEdit");
    expect(admin).toContain("authorityBlock(data ?? [], storeId, domain)");
    expect(admin).toContain("Preço controlado pelo ERP/PDV nesta loja");
    expect(admin).toContain("Promoção controlada pelo ERP/PDV nesta loja");
    // Sem migration 0012, painel segue como hoje (sem bloqueio).
    expect(admin).toContain("isMissingIntegrationMigrationError(error)) return;");
  });
});
