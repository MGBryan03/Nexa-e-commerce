import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Fase 26 (migration + schemas + server functions) — contrato da
 * migration 0017, sem backend: lê SQL/TS como texto (mesmo padrão de
 * fase24-contract). A migration NÃO foi aplicada; o que só o banco
 * aplicado prova (RLS de verdade, lock sob concorrência, trigger de
 * notificação disparando) fica para a homologação em ambiente
 * identificado.
 */

const sql = readFileSync("drizzle/migrations/0017_fase26_meus_pedidos.sql", "utf8");
const schemas = readFileSync("src/lib/my-orders-schemas.ts", "utf8");
const functions = readFileSync("src/lib/my-orders.functions.ts", "utf8");

const TABLES = ["order_reviews", "order_cancellation_requests", "order_customer_info_requests"];

const AUTH_RPCS = [
  "my_orders_list",
  "my_orders_get",
  "my_orders_decide_substitution",
  "my_orders_request_cancellation",
  "my_orders_review_order",
  "my_orders_respond_info_request",
  "my_orders_revoke_guest_token",
  "my_orders_rotate_guest_token",
];

const GUEST_RPCS = [
  "guest_my_order_get",
  "guest_my_order_decide_substitution",
  "guest_my_order_request_cancellation",
  "guest_my_order_review",
  "guest_my_order_respond_info",
  "guest_my_order_revoke_token",
];

const NOTIFICATION_EVENTS = [
  "order_received",
  "order_awaiting_payment",
  "order_confirmed",
  "order_preparing",
  "order_ready",
  "order_out_for_delivery",
  "order_delivered",
  "order_cancelled",
  "order_substitution_requested",
  "order_substitution_decided",
  "order_info_requested",
  "order_cancellation_requested",
  "order_cancellation_decided",
];

/** Recorta o corpo de uma função SQL p/ asserções de escopo. */
function sqlFunction(name: string): string {
  const start = sql.indexOf(`FUNCTION public.${name}(`);
  expect(start, `função ${name} existe`).toBeGreaterThan(-1);
  const ends = [sql.indexOf("\nEND $$;", start), sql.indexOf("\n$$;", start)].filter((i) => i > -1);
  return sql.slice(start, Math.min(...ends));
}

describe("Fase 26 — migration 0017: escopo e não destrutiva", () => {
  it("declara não aplicada, ordem depois da 0016 e não apaga nada", () => {
    expect(sql).toContain("migration NÃO aplicada");
    expect(sql).toContain("depois da 0016");
    expect(sql).not.toMatch(/DROP TABLE/i);
    expect(sql).not.toMatch(/DROP COLUMN/i);
    // DELETE só em comentário/trigger imutável, nunca limpando dado.
    expect(sql).not.toMatch(/^\s*DELETE FROM/im);
    for (const table of TABLES) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS public.${table}`);
      expect(sql).toMatch(new RegExp(`ALTER TABLE public\\.${table}\\s+ENABLE ROW LEVEL SECURITY`));
    }
  });

  it("tabelas novas: leitura do dono/admin, escrita só via RPC", () => {
    for (const table of TABLES) {
      expect(sql).toMatch(
        new RegExp(`REVOKE ALL ON public\\.${table}\\s+FROM PUBLIC, anon, authenticated`),
      );
      expect(sql).toContain(`GRANT SELECT ON public.${table} TO authenticated`);
      // Nenhum INSERT/UPDATE/DELETE direto p/ authenticated.
      expect(sql).not.toMatch(
        new RegExp(
          `GRANT (SELECT, )?(INSERT|UPDATE|DELETE)[^;]*ON public\\.${table}\\s+TO authenticated`,
        ),
      );
    }
    expect(sql).toContain('"Avaliação: cliente lê a própria"');
    expect(sql).toContain('"Cancelamento: cliente lê o próprio"');
    expect(sql).toContain('"Info solicitada: cliente lê a própria"');
    expect(sql).toContain('"Substituições: cliente lê as próprias"');
  });
});

describe("Fase 26 — token do visitante: validade e revogação", () => {
  it("estende a 0014 com expires/revoked, graça de 90 dias e trigger", () => {
    expect(sql).toContain("guest_token_expires_at timestamptz");
    expect(sql).toContain("guest_token_revoked_at timestamptz");
    expect(sql).toContain("now() + interval '90 days'");
    expect(sql).toContain("orders_guest_token_expiry_default");
    expect(sql).toContain("BEFORE INSERT OR UPDATE OF guest_token_hash");
    // Hash/validade/revogação não editáveis direto pela API.
    expect(sql).toContain("REVOKE UPDATE (guest_token_hash, guest_token_expires_at,");
  });

  it("resolução recusa formato errado, expirado e revogado igual", () => {
    const resolve = sqlFunction("my_orders_resolve_guest");
    expect(resolve).toContain("'^[0-9a-f]{64}$'");
    expect(resolve).toContain("guest_token_revoked_at IS NULL");
    expect(resolve).toContain("guest_token_expires_at > now()");
    // guest_order_lookup da 0014 passa a respeitar os dois também.
    const lookup = sqlFunction("guest_order_lookup");
    expect(lookup).toContain("guest_token_revoked_at IS NULL");
    expect(lookup).toContain("guest_token_expires_at > now()");
    expect(sql).toContain("guest_link_invalid");
  });

  it("revogar/renovar: dono ou admin; renovar só recebe hash", () => {
    const rotate = sqlFunction("my_orders_rotate_guest_token");
    expect(rotate).toContain("o.user_id = v_uid OR public.has_role(v_uid, 'admin')");
    expect(rotate).toContain("_valid_days NOT BETWEEN 1 AND 365");
    expect(rotate).toContain("guest_token_revoked_at = NULL");
    expect(sqlFunction("guest_my_order_revoke_token")).toContain("guest_token_revoked_at = now()");
    // Servidor gera o token e manda só o hash; claro volta uma vez.
    expect(functions).toContain("generateOpaqueToken()");
    expect(functions).toContain("hashOpaqueToken(token)");
    expect(functions).toContain("guestToken: token");
  });
});

describe("Fase 26 — acesso indevido indistinguível de inexistente", () => {
  it("cliente autenticado: dono é auth.uid(), nunca parâmetro", () => {
    const list = sqlFunction("my_orders_list");
    expect(list).toContain("v_uid uuid := auth.uid()");
    expect(list).toContain("o.user_id = v_uid");
    const assertOwn = sqlFunction("my_orders_assert_own");
    expect(assertOwn).toContain("o.user_id = v_uid");
    expect(assertOwn).toContain("RAISE EXCEPTION 'order_not_found'");
    for (const rpc of AUTH_RPCS) {
      expect(sql).toContain(`FUNCTION public.${rpc}(`);
      // EXECUTE só authenticated: anon e service_role fora.
      expect(sql).toMatch(
        new RegExp(
          `REVOKE ALL ON FUNCTION public\\.${rpc}\\([\\s\\S]*?FROM PUBLIC, anon, service_role`,
        ),
      );
    }
    expect(schemas).not.toContain("user_id:");
  });

  it("visitante: RPCs só service_role, anon/authenticated sem EXECUTE", () => {
    for (const rpc of GUEST_RPCS) {
      expect(sql).toContain(`FUNCTION public.${rpc}(`);
      expect(sql).toMatch(
        new RegExp(
          `REVOKE ALL ON FUNCTION public\\.${rpc}\\([\\s\\S]*?FROM PUBLIC, anon, authenticated`,
        ),
      );
      expect(sql).toMatch(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${rpc}\\(`));
    }
    // Servidor hasheia e limita taxa antes de chamar.
    expect(functions).toContain("hashOpaqueToken(data.token)");
    expect(functions).toContain("checkCheckoutRateLimit");
    expect(functions).toContain('"guest_lookup"');
  });

  it("substituição/info de outro pedido não vazam existência", () => {
    expect(sqlFunction("my_orders_core_decide_substitution")).toContain(
      "WHERE s.id = _substitution_id AND s.order_id = _order_id",
    );
    expect(sqlFunction("my_orders_core_respond_info")).toContain(
      "WHERE r.id = _request_id AND r.order_id = _order_id",
    );
  });

  it("helpers internos sem EXECUTE p/ nenhum papel da API", () => {
    for (const helper of [
      "my_orders_notify",
      "my_orders_timeline",
      "my_orders_detail_json",
      "my_orders_resolve_guest",
      "my_orders_core_decide_substitution",
      "my_orders_core_request_cancellation",
      "my_orders_core_review",
      "my_orders_core_respond_info",
    ]) {
      expect(sql).toMatch(
        new RegExp(
          `REVOKE ALL ON FUNCTION public\\.${helper}\\([\\s\\S]*?FROM PUBLIC, anon, authenticated, service_role`,
        ),
      );
    }
  });
});

describe("Fase 26 — detalhe e timeline sem notas internas", () => {
  it("detalhe não projeta nota interna, ator, prioridade nem hash", () => {
    const detail = sqlFunction("my_orders_detail_json");
    for (const forbidden of [
      "'internal_notes'",
      "'assigned_to'",
      "'checked_by'",
      "'packed_by'",
      "'priority'",
      "'ops_version'",
      "'guest_token_hash'",
      "order_internal_notes",
    ])
      expect(detail).not.toContain(forbidden);
    // Visitante minimizado: telefone/endereço/CEP só com _include_pii.
    expect(detail).toContain("CASE WHEN _include_pii");
    expect(sqlFunction("guest_my_order_get")).toContain("my_orders_detail_json(v_order_id, false)");
    expect(sqlFunction("my_orders_get")).toContain("my_orders_detail_json(_order_id, true)");
  });

  it("timeline é whitelist sem reason/actor_id de order_events", () => {
    const timeline = sqlFunction("my_orders_timeline");
    expect(timeline).toContain("e.event_type IN (");
    expect(timeline).not.toContain("e.reason");
    expect(timeline).not.toContain("e.actor_id");
    expect(timeline).not.toContain("order.assigned");
    expect(timeline).not.toContain("order.picking_updated");
    // Metadata só chaves seguras.
    for (const key of ["decision", "approved_action", "price_diff_cents"])
      expect(timeline).toContain(`e.metadata -> '${key}'`);
  });
});

describe("Fase 26 — ações do cliente", () => {
  it("substituição: diff congelado, total intacto, aplicar é da loja", () => {
    const core = sqlFunction("my_orders_core_decide_substitution");
    expect(core).toContain("decision_source = 'customer'");
    expect(core).toContain("'total_changed', false");
    expect(core).toContain("awaiting_store_apply");
    expect(core).toContain("store_will_propose_alternative");
    // Não recalcula preço do catálogo nem mexe em orders.total.
    expect(core).not.toContain("FROM public.products");
    expect(core).not.toContain("UPDATE public.orders SET");
    expect(core).toContain("substitution_already_decided");
  });

  it("cancelamento: automático antes da separação, loja decide depois", () => {
    const core = sqlFunction("my_orders_core_request_cancellation");
    expect(core).toContain(
      "'received', 'awaiting_payment', 'confirmed',\n       'picking', 'awaiting_substitution'",
    );
    expect(core).toContain("my_orders_has_captured_payment");
    expect(core).toContain("cancellation_not_allowed");
    expect(core).toContain("awaiting_store_decision");
    expect(sql).toContain("order_cancellation_one_open_key");
    // Aprovar na loja reusa a porta operacional da 0016.
    expect(sqlFunction("admin_decide_cancellation_request")).toContain("admin_transition_order(");
    expect(sqlFunction("admin_decide_cancellation_request")).toContain(
      "has_role(auth.uid(), 'admin')",
    );
  });

  it("avaliação: pós-entrega, uma por pedido, janela de 90 dias", () => {
    expect(sql).toContain("CONSTRAINT order_reviews_one_per_order UNIQUE (order_id)");
    expect(sql).toContain("rating integer NOT NULL CHECK (rating BETWEEN 1 AND 5)");
    const core = sqlFunction("my_orders_core_review");
    expect(core).toContain("operational_status <> 'delivered'");
    expect(core).toContain("already_reviewed");
    expect(core).toContain("review_window_closed");
    expect(sql).toContain("order_reviews_immutable");
  });

  it("info solicitada: loja pede, cliente confirma/corrige, vence", () => {
    for (const kind of [
      "confirm_address",
      "confirm_phone",
      "confirm_schedule",
      "confirm_weight",
      "other",
    ]) {
      expect(sql).toContain(`'${kind}'`);
      expect(schemas).toContain(`"${kind}"`);
    }
    expect(sql).toContain("order_info_one_pending_per_kind_key");
    const core = sqlFunction("my_orders_core_respond_info");
    expect(core).toContain("info_request_expired");
    expect(core).toContain("info_request_already_responded");
    expect(sqlFunction("admin_request_order_info")).toContain("has_role(auth.uid(), 'admin')");
  });

  it("idempotência em toda ação (chave única ou replay de estado)", () => {
    expect(sql).toContain("order_reviews_idempotency_key");
    expect(sql).toContain("order_cancellation_idempotency_key");
    expect(sql).toContain("order_info_idempotency_key");
    expect(sql).toContain("idempotency_conflict");
    expect(sql).toContain("'duplicate', true");
    expect(schemas).toContain("idempotency_key: idempotencyKey");
  });
});

describe("Fase 26 — notificações só no centro in-app", () => {
  it("eventos novos no CHECK e nos schemas, com order_id e dedupe", () => {
    for (const event of NOTIFICATION_EVENTS) {
      expect(sql).toContain(`'${event}'`);
      expect(schemas).toContain(`"${event}"`);
    }
    expect(sql).toContain("notifications_user_dedupe_key");
    expect(sql).toContain("ON CONFLICT (user_id, dedupe_key)");
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS order_id uuid");
  });

  it("produtor é in_app/sent; nenhum WhatsApp/e-mail/push", () => {
    const notify = sqlFunction("my_orders_notify");
    expect(notify).toContain("'in_app', 'sent'");
    expect(notify).not.toContain("whatsapp");
    expect(notify).not.toContain("channel_email");
    expect(sql).not.toContain("'whatsapp',");
    expect(sql).not.toContain("'push',");
    expect(sql).not.toContain("'email',");
    // Preferências da 0001 respeitadas nos marcos de status.
    expect(notify).toContain("notification_preferences");
    // Cliente só lê e marca lida.
    expect(sql).toContain("GRANT UPDATE (read_at) ON public.notifications");
    expect(sql).toContain("REVOKE INSERT, UPDATE, DELETE ON public.notifications");
  });

  it("triggers de pedido/substituição/info/cancelamento", () => {
    for (const trigger of [
      "orders_notify_received",
      "orders_notify_status",
      "order_substitutions_notify",
      "order_info_requests_notify",
      "order_cancellation_requests_notify",
    ])
      expect(sql).toContain(`CREATE TRIGGER ${trigger}`);
  });
});

describe("Fase 26 — server functions e fallback honesto", () => {
  it("auth nas funções do cliente, token+hash nas do visitante", () => {
    expect(functions).toContain("requireSupabaseAuth");
    for (const fn of [
      "listMyOrders",
      "getMyOrder",
      "decideMySubstitution",
      "requestMyCancellation",
      "reviewMyOrder",
      "respondMyInfoRequest",
      "revokeMyGuestToken",
      "rotateMyGuestToken",
      "getGuestMyOrder",
      "decideGuestSubstitution",
      "requestGuestCancellation",
      "reviewGuestOrder",
      "respondGuestInfoRequest",
      "revokeGuestTokenByToken",
      "adminRequestOrderInfo",
      "adminDecideCancellationRequest",
    ])
      expect(functions).toContain(`export const ${fn} = createServerFn`);
    // RPCs chamadas pelo servidor existem na migration.
    for (const rpc of [...AUTH_RPCS, ...GUEST_RPCS]) expect(functions).toContain(`"${rpc}"`);
  });

  it("sem a 0017: RLS legado + guest_order_lookup, ações recusadas", () => {
    expect(functions).toContain("fallbackList");
    expect(functions).toContain("fallbackGet");
    expect(functions).toContain('"guest_order_lookup"');
    expect(functions).toContain("migrationApplied: false");
    expect(functions).toContain("migration_unavailable");
    expect(functions).toContain("MY_ORDERS_MIGRATION_MESSAGE");
    // Fallback não promete ação que o servidor recusaria.
    expect(functions).toContain("can_request_cancellation: false");
    expect(functions).toContain("can_review: false");
  });

  it("link inválido e pedido alheio têm a mesma cara", () => {
    expect(functions).toContain("GUEST_LINK_INVALID_MESSAGE");
    expect(functions).toContain("guest_link_invalid");
    expect(functions).toContain("order_not_found");
    expect(functions).toContain("MY_ORDER_NOT_FOUND_MESSAGE");
  });
});
