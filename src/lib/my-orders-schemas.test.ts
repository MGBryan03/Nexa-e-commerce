import { describe, expect, it } from "vitest";
import {
  adminDecideCancellationRequestSchema,
  adminRequestOrderInfoSchema,
  canRequestCancellation,
  canReviewOrder,
  decideGuestSubstitutionSchema,
  decideMySubstitutionSchema,
  getGuestMyOrderSchema,
  getMyOrderSchema,
  listMyOrdersSchema,
  requestGuestCancellationSchema,
  respondMyInfoRequestSchema,
  reviewGuestOrderSchema,
  reviewMyOrderSchema,
  rotateMyGuestTokenSchema,
} from "./my-orders-schemas";
import {
  isMissingMyOrdersMigrationError,
  mapGuestLookupDetail,
  mapLegacyOrderDetail,
  mapMyOrderDetail,
} from "./my-orders.functions";

const orderId = "00000000-0000-4000-8000-000000000001";
const subId = "00000000-0000-4000-8000-000000000002";
const key = "00000000-0000-4000-8000-000000000003";
const token = "a".repeat(43);

describe("schemas Meus Pedidos (Fase 26): cliente autenticado", () => {
  it("lista: defaults, filtro operacional e strict", () => {
    expect(listMyOrdersSchema.parse({})).toMatchObject({
      limit: 20,
      offset: 0,
    });
    expect(listMyOrdersSchema.parse(undefined)).toMatchObject({ limit: 20 });
    expect(listMyOrdersSchema.parse({ operational_status: "picking", limit: 5 })).toMatchObject({
      operational_status: "picking",
      limit: 5,
    });
    expect(() => listMyOrdersSchema.parse({ limit: 101 })).toThrow();
    expect(() => listMyOrdersSchema.parse({ operational_status: "preparing" })).toThrow();
    // Cliente nunca informa de quem são os pedidos.
    expect(() => listMyOrdersSchema.parse({ user_id: orderId })).toThrow();
  });

  it("detalhe/ações exigem uuid e idempotency_key", () => {
    expect(getMyOrderSchema.parse({ order_id: orderId }).order_id).toBe(orderId);
    expect(() => getMyOrderSchema.parse({ order_id: "123" })).toThrow();
    expect(() => reviewMyOrderSchema.parse({ order_id: orderId, rating: 5 })).toThrow();
    expect(() =>
      reviewMyOrderSchema.parse({
        order_id: orderId,
        rating: 5,
        idempotency_key: "retry-1",
      }),
    ).toThrow();
  });

  it("substituição: aprovar substituto/remoção, recusar sem ação", () => {
    const base = {
      order_id: orderId,
      substitution_id: subId,
      idempotency_key: key,
    };
    expect(
      decideMySubstitutionSchema.parse({
        ...base,
        decision: "approved",
        approved_action: "removal",
      }).approved_action,
    ).toBe("removal");
    expect(decideMySubstitutionSchema.parse({ ...base, decision: "rejected" }).decision).toBe(
      "rejected",
    );
    expect(() =>
      decideMySubstitutionSchema.parse({
        ...base,
        decision: "rejected",
        approved_action: "substitute",
      }),
    ).toThrow();
    expect(() => decideMySubstitutionSchema.parse({ ...base, decision: "applied" })).toThrow();
    // Aplicar é da loja: cliente não manda financial_approved/total.
    expect(() =>
      decideMySubstitutionSchema.parse({
        ...base,
        decision: "approved",
        financial_approved: true,
      }),
    ).toThrow();
  });

  it("avaliação 1–5 inteira e comentário limitado", () => {
    expect(
      reviewMyOrderSchema.parse({
        order_id: orderId,
        rating: 4,
        comment: "  chegou rápido  ",
        idempotency_key: key,
      }).comment,
    ).toBe("chegou rápido");
    for (const rating of [0, 6, 4.5])
      expect(() =>
        reviewMyOrderSchema.parse({
          order_id: orderId,
          rating,
          idempotency_key: key,
        }),
      ).toThrow();
  });

  it("confirmar info: corrigir exige texto", () => {
    const base = { order_id: orderId, request_id: subId, idempotency_key: key };
    expect(respondMyInfoRequestSchema.parse({ ...base, confirmed: true }).confirmed).toBe(true);
    expect(() => respondMyInfoRequestSchema.parse({ ...base, confirmed: false })).toThrow();
    expect(
      respondMyInfoRequestSchema.parse({
        ...base,
        confirmed: false,
        response: "O número certo é 123",
      }).response,
    ).toContain("123");
  });

  it("rotação de link: validade 1–365, padrão 90", () => {
    expect(rotateMyGuestTokenSchema.parse({ order_id: orderId })).toMatchObject({ valid_days: 90 });
    expect(() => rotateMyGuestTokenSchema.parse({ order_id: orderId, valid_days: 366 })).toThrow();
  });
});

describe("schemas Meus Pedidos (Fase 26): visitante pelo token", () => {
  it("token opaco mínimo; link curto/malformado é recusado", () => {
    expect(getGuestMyOrderSchema.parse({ token }).token).toBe(token);
    expect(() => getGuestMyOrderSchema.parse({ token: "abc" })).toThrow();
    expect(() => getGuestMyOrderSchema.parse({ token: "" })).toThrow();
    expect(() => getGuestMyOrderSchema.parse({})).toThrow();
    // Token identifica o pedido: order_id junto é campo desconhecido.
    expect(() => getGuestMyOrderSchema.parse({ token, order_id: orderId })).toThrow();
  });

  it("ações do visitante levam token + idempotência, sem user_id", () => {
    expect(
      decideGuestSubstitutionSchema.parse({
        token,
        substitution_id: subId,
        decision: "approved",
        idempotency_key: key,
      }).decision,
    ).toBe("approved");
    expect(requestGuestCancellationSchema.parse({ token, idempotency_key: key }).token).toBe(token);
    expect(() =>
      reviewGuestOrderSchema.parse({
        token,
        rating: 5,
        idempotency_key: key,
        user_id: orderId,
      }),
    ).toThrow();
  });
});

describe("schemas Meus Pedidos (Fase 26): lado da loja", () => {
  it("pedir info exige tipo/mensagem; recusar cancelamento exige motivo", () => {
    expect(
      adminRequestOrderInfoSchema.parse({
        order_id: orderId,
        kind: "confirm_address",
        message: "O endereço está certo?",
        idempotency_key: key,
      }).kind,
    ).toBe("confirm_address");
    expect(() =>
      adminRequestOrderInfoSchema.parse({
        order_id: orderId,
        kind: "cpf",
        message: "x",
        idempotency_key: key,
      }),
    ).toThrow();
    expect(() =>
      adminDecideCancellationRequestSchema.parse({
        request_id: subId,
        decision: "rejected",
      }),
    ).toThrow();
    expect(
      adminDecideCancellationRequestSchema.parse({
        request_id: subId,
        decision: "rejected",
        reason: "Pedido já saiu para entrega",
      }).decision,
    ).toBe("rejected");
  });

  it("regras puras espelham a RPC", () => {
    for (const s of [
      "received",
      "awaiting_payment",
      "confirmed",
      "picking",
      "awaiting_substitution",
    ])
      expect(canRequestCancellation(s)).toBe(true);
    for (const s of [
      "checked",
      "packed",
      "ready",
      "out_for_delivery",
      "delivered",
      "cancelled",
      null,
    ])
      expect(canRequestCancellation(s)).toBe(false);
    expect(canReviewOrder("delivered", false)).toBe(true);
    expect(canReviewOrder("delivered", true)).toBe(false);
    expect(canReviewOrder("out_for_delivery", false)).toBe(false);
  });
});

describe("mappers Meus Pedidos: nada interno atravessa", () => {
  const rawDetail = {
    id: orderId,
    order_number: "MM-1001",
    status: "preparing",
    operational_status: "awaiting_substitution",
    customer_name: "Maria",
    customer_phone: null,
    fulfillment_type: "delivery",
    delivery_address: null,
    total: 42.5,
    subtotal: 40,
    delivery_fee: 2.5,
    discount: 0,
    created_at: "2026-12-29T10:00:00Z",
    // Campos que NUNCA podem sair p/ o cliente, mesmo se a RPC vazar:
    internal_notes: "cliente chato",
    assigned_to: subId,
    guest_token_hash: "f".repeat(64),
    priority: "high",
    items: [],
    timeline: [
      {
        id: null,
        type: "order.created",
        label: "Pedido recebido",
        from_status: null,
        to_status: "received",
        at: "2026-12-29T10:00:00Z",
        details: {},
        reason: "nota interna",
        actor_id: subId,
      },
    ],
    substitutions: [],
    info_requests: [],
    cancellation_requests: [],
    review: null,
    guest_link: { active: true, expires_at: "2027-03-29T10:00:00Z" },
    actions: {
      can_request_cancellation: true,
      cancellation_mode: "store_review",
      can_review: false,
      pending_substitutions: 1,
      pending_info_requests: 0,
    },
  };

  it("detalhe mapeia e descarta nota interna/hash/responsável", () => {
    const detail = mapMyOrderDetail(rawDetail);
    expect(detail?.operationalStatusLabel).toBe("Aguardando substituição");
    expect(detail?.actions.cancellationMode).toBe("store_review");
    const serialized = JSON.stringify(detail);
    expect(serialized).not.toContain("cliente chato");
    expect(serialized).not.toContain("f".repeat(64));
    expect(serialized).not.toContain("nota interna");
    expect(serialized).not.toContain("internal_notes");
    expect(serialized).not.toContain("assigned_to");
  });

  it("resposta malformada/link inválido vira null (não quebra)", () => {
    expect(mapMyOrderDetail(null)).toBeNull();
    expect(mapMyOrderDetail({})).toBeNull();
    expect(mapMyOrderDetail("MM-1001")).toBeNull();
    expect(mapMyOrderDetail({ id: orderId })).toBeNull();
  });

  it("fallback legado: timeline só do nascimento, ações desligadas", () => {
    const detail = mapLegacyOrderDetail(
      {
        id: orderId,
        order_number: "MM-1002",
        status: "confirmed",
        customer_name: "Maria",
        customer_phone: "11999999999",
        delivery_address: "Rua X, 1",
        subtotal: 10,
        delivery_fee: 0,
        discount: 0,
        total: 10,
        created_at: "2026-12-29T10:00:00Z",
      },
      [],
      true,
    );
    expect(detail.migrationApplied).toBe(false);
    expect(detail.operationalStatus).toBe("confirmed");
    expect(detail.timeline).toHaveLength(1);
    expect(detail.actions.canRequestCancellation).toBe(false);
    expect(detail.actions.canReview).toBe(false);
    expect(detail.substitutions).toEqual([]);
  });

  it("fallback visitante minimiza PII", () => {
    const detail = mapGuestLookupDetail({
      id: orderId,
      order_number: "MM-1003",
      status: "pending_confirmation",
      customer_name: "Maria",
      fulfillment_type: "delivery",
      subtotal: 10,
      delivery_fee: 0,
      discount: 0,
      total: 10,
      created_at: "2026-12-29T10:00:00Z",
      items: [
        {
          product_id: "p1",
          name: "Arroz",
          quantity: 1,
          unit_price: 10,
          subtotal: 10,
          sale_mode: "unit",
        },
      ],
    });
    expect(detail.customerPhone).toBeNull();
    expect(detail.deliveryAddress).toBeNull();
    expect(detail.items[0]?.name).toBe("Arroz");
    expect(detail.migrationApplied).toBe(false);
  });

  it("erro de migration ausente é reconhecido p/ fallback", () => {
    expect(isMissingMyOrdersMigrationError({ code: "42883" })).toBe(true);
    expect(isMissingMyOrdersMigrationError({ code: "PGRST202" })).toBe(true);
    expect(
      isMissingMyOrdersMigrationError({
        message: "Could not find the function public.my_orders_list",
      }),
    ).toBe(true);
    expect(isMissingMyOrdersMigrationError({ code: "23505" })).toBe(false);
    expect(isMissingMyOrdersMigrationError(null)).toBe(false);
  });
});
