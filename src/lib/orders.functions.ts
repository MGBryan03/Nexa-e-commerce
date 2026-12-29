import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import {
  checkoutFingerprint,
  checkoutItemSchema,
  checkCheckoutRateLimit,
  fulfillmentTypeSchema,
  generateOpaqueToken,
  hashOpaqueToken,
  isMissingCheckoutMigrationError,
  normalizeCep,
  PICKUP_UNAVAILABLE_MESSAGE,
  PRICE_CHANGED_MESSAGE,
  priceChangeProblems,
  RATE_LIMITED_MESSAGE,
  recalculateCheckoutPrices,
  requestIpMaterial,
  resolveCheckoutUserId,
  sha256Hex,
  substitutionPreferenceSchema,
  type CheckoutProblem,
  type FulfillmentType,
  type SubstitutionPreference,
} from "@/lib/checkout.functions";
import {
  COUPON_UNAVAILABLE_MESSAGE,
  couponCodeSchema,
  couponErrorMessage,
  couponErrorReason,
  isMissingPromoMigrationError,
  normalizeCouponCode,
} from "@/lib/promo-schemas";

/**
 * Pedido (checkout). Fase 23: fulfillment delivery/pickup, instruções,
 * preferência de substituição, confirmação de mudança de preço
 * (expectedUnitPriceCents por item + confirmChanges) e token de
 * acompanhamento do visitante.
 *
 * Caminho principal: RPC place_order_checkout (migration 0014), que
 * delega p/ place_order_promo/place_order na mesma transação (preço,
 * estoque, frete e capacidade da faixa continuam atômicos no banco) e
 * grava fulfillment/instruções/substituição/CEP/hash do token/
 * fingerprint. Retirada não pede CEP/endereço e não paga frete.
 *
 * Fallback honesto sem a 0014: entrega vende pelo fluxo da Fase 22
 * (promo/legado), com instruções/substituição preservadas em notes;
 * retirada retorna pickup_unavailable e nenhum token é emitido —
 * nunca simula o que o banco ainda não suporta.
 *
 * Antes da RPC o servidor recalcula o preço atual de cada item no
 * banco: se algum difere do expectedUnitPriceCents que o cliente viu e
 * confirmChanges não veio, recusa com price_changed + problems (sem
 * criar pedido). Retry idempotente de pedido já criado não passa por
 * essa checagem: devolve o pedido gravado. A mensagem de WhatsApp é
 * montada pela UI a partir dos itens/totais persistidos devolvidos
 * aqui (order_items), nunca de preço do navegador.
 */
const placeOrderSchema = z
  .object({
    idempotencyKey: z.string().uuid(),
    customerName: z.string().trim().min(2).max(120),
    customerPhone: z
      .string()
      .trim()
      .max(30)
      .refine((v) => {
        const d = v.replace(/\D/g, "").length;
        return d >= 10 && d <= 11;
      }),
    /** Fase 23: 'delivery' (padrão legado) ou 'pickup' (retirada). */
    fulfillmentType: fulfillmentTypeSchema.default("delivery"),
    /** Obrigatórios só na entrega; na retirada são ignorados. */
    cep: z.string().trim().max(10).nullable().optional(),
    deliveryAddress: z.string().trim().max(400).nullable().optional(),
    deliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    deliverySlot: z.string().min(1).max(20),
    paymentMethod: z.enum(["pix", "card_on_delivery", "cash"]).nullable(),
    /**
     * Fase 22 (opcional): cupom informado pelo cliente. Só o código vai ao
     * servidor — desconto é calculado na RPC place_order_promo sobre os
     * itens gravados; cupom inválido derruba a transação (pedido não nasce).
     */
    couponCode: couponCodeSchema.nullable().optional(),
    notes: z.string().trim().max(500).default(""),
    /** Instruções de entrega/retirada (ex.: "tocar interfone 12"). */
    deliveryInstructions: z.string().trim().max(500).default(""),
    /** O que fazer se faltar um item na separação. */
    substitutionPreference: substitutionPreferenceSchema.default("contact_me"),
    /**
     * true = cliente viu os preços atuais (após um price_changed) e
     * confirmou. Sem isso, preço diferente do esperado recusa o pedido.
     */
    confirmChanges: z.boolean().default(false),
    /** Sessão do carrinho abandonado a marcar como convertida (opcional). */
    abandonedSessionId: z.string().trim().min(16).max(128).optional(),
    items: z.array(checkoutItemSchema).min(1).max(200),
  })
  .superRefine((data, ctx) => {
    if (data.fulfillmentType !== "delivery") return;
    if (!data.cep || !/^\d{5}-?\d{3}$/.test(data.cep)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["cep"],
        message: "Informe um CEP válido para entrega.",
      });
    }
    if (!data.deliveryAddress || data.deliveryAddress.trim().length < 8) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["deliveryAddress"],
        message: "Informe o endereço de entrega.",
      });
    }
  });

export type PlaceOrderInput = z.input<typeof placeOrderSchema>;

export type PlaceOrderResult =
  | {
      ok: true;
      duplicate: boolean;
      id: string;
      orderNumber: string;
      subtotal: number;
      deliveryFee: number;
      discount: number;
      total: number;
      /** Itens exatamente como gravados no servidor (nome e preço do pedido). */
      items: { name: string; qty: number; unitPrice: number }[];
      /** Fase 22: promoções aplicadas (snapshot do servidor), quando houver. */
      promotions?:
        | {
            promotionId: string | null;
            name: string;
            type: string;
            couponCode: string | null;
            discountCents: number;
          }[]
        | undefined;
      couponCode?: string | null;
      /** Fase 23: como o pedido será entregue/retirado, como gravado. */
      fulfillmentType: FulfillmentType;
      deliveryInstructions: string;
      substitutionPreference: SubstitutionPreference;
      /**
       * Token de acompanhamento do visitante, devolvido UMA vez (só o
       * SHA-256 fica no banco). Ausente p/ cliente logado, em retry
       * idempotente e sem a migration 0014.
       */
      guestToken?: string;
      /** false = pedido caiu no fluxo legado (0014 ainda não aplicada). */
      checkoutMigrationApplied: boolean;
    }
  | {
      ok: false;
      error:
        | "empty_cart"
        | "invalid_slot"
        | "slot_unavailable"
        | "slot_full"
        | "items"
        | "unavailable"
        | "invalid_cep"
        | "out_of_area"
        | "closed_day"
        | "duplicate_booking"
        | "below_minimum"
        | "invalid_coupon"
        | "coupon_unavailable"
        | "price_changed"
        | "pickup_unavailable"
        | "rate_limited"
        | "idempotency_conflict"
        | "invalid_checkout";
      /** Fase 22: motivo/mensagem do cupom recusado, quando error é de cupom. */
      couponError?: string;
      message?: string;
      problems?: CheckoutProblem[];
    };

const SUBSTITUTION_LABELS: Record<SubstitutionPreference, string> = {
  contact_me: "ligar/mensagem antes de substituir",
  replace_similar: "substituir por similar",
  remove_item: "remover o item que faltar",
};

/** Registra o pedido: o servidor recalcula preços, estoque, frete e capacidade da faixa. */
export const placeOrder = createServerFn({ method: "POST" })
  .inputValidator((data: PlaceOrderInput) => placeOrderSchema.parse(data))
  .handler(async ({ data }): Promise<PlaceOrderResult> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    // Cliente com conta: o token é verificado aqui; nunca confiamos em um user_id enviado.
    const userId = await resolveCheckoutUserId(supabaseAdmin);
    const fulfillmentType = data.fulfillmentType;
    const couponCode = normalizeCouponCode(data.couponCode);
    const phoneDigits = data.customerPhone.replace(/\D/g, "");

    // Antiabuso persistente (0014): sem a migration, libera (fail-open
    // documentado em checkout.functions.ts); bloqueio só é explícito.
    const rate = await checkCheckoutRateLimit(
      supabaseAdmin,
      "place_order",
      `${requestIpMaterial()}:${phoneDigits}`,
      15,
      600,
    );
    if (!rate.allowed) {
      return {
        ok: false,
        error: "rate_limited",
        message: RATE_LIMITED_MESSAGE,
      } as PlaceOrderResult;
    }

    // Retry idempotente: pedido já criado volta como está, sem passar
    // pela checagem de preço atual (o snapshot gravado é a verdade).
    const { data: existingOrder } = await supabaseAdmin
      .from("orders")
      .select("id")
      .eq("idempotency_key", data.idempotencyKey)
      .maybeSingle();

    if (!existingOrder) {
      // Fase 27: entrega/retirada desligadas no painel não vendem.
      // Colunas ausentes (sem a 0018) = ativo, como antes.
      const { data: fulfillmentSettings } = await supabaseAdmin
        .from("delivery_settings")
        .select("*")
        .maybeSingle();
      const flags = (fulfillmentSettings ?? {}) as {
        delivery_enabled?: boolean;
        pickup_enabled?: boolean;
      };
      if (fulfillmentType === "pickup" && flags.pickup_enabled === false) {
        return {
          ok: false,
          error: "pickup_unavailable",
          message: "Retirada indisponível no momento.",
        } as PlaceOrderResult;
      }
      if (fulfillmentType === "delivery" && flags.delivery_enabled === false) {
        return {
          ok: false,
          error: "unavailable",
          message: "Entrega indisponível no momento.",
        } as PlaceOrderResult;
      }
      // Preço atual do banco antes de criar: mudou e não confirmou ->
      // price_changed com os problems, nenhum pedido nasce.
      const { lines, problems, dbError } = await recalculateCheckoutPrices(
        supabaseAdmin,
        data.items,
      );
      const hasExpected = data.items.some((i) => i.expectedUnitPriceCents != null);
      if (dbError && hasExpected) {
        return {
          ok: false,
          error: "unavailable",
          message: "Não foi possível confirmar os preços agora. Tente de novo.",
        } as PlaceOrderResult;
      }
      if (!dbError && problems.length) {
        return { ok: false, error: "items", problems } as PlaceOrderResult;
      }
      if (!dbError && !data.confirmChanges) {
        const changes = priceChangeProblems(data.items, lines);
        if (changes.length) {
          return {
            ok: false,
            error: "price_changed",
            message: PRICE_CHANGED_MESSAGE,
            problems: changes,
          } as PlaceOrderResult;
        }
      }
    }

    const guestToken = userId ? null : generateOpaqueToken();
    const baseOrderArgs = {
      _idempotency_key: data.idempotencyKey,
      _user_id: userId as string,
      _customer_name: data.customerName,
      _customer_phone: data.customerPhone,
      _cep: fulfillmentType === "pickup" ? null : (normalizeCep(data.cep) ?? data.cep),
      _delivery_address: fulfillmentType === "pickup" ? null : (data.deliveryAddress ?? null),
      _delivery_date: data.deliveryDate,
      _delivery_slot: data.deliverySlot,
      _payment_method: data.paymentMethod as string,
      _notes: data.notes,
      _items: data.items.map((i) => ({
        product_id: i.productId,
        quantity: i.quantity,
        ...(i.variantId ? { variant_id: i.variantId } : {}),
        ...(i.estimatedGrams != null ? { estimated_grams: i.estimatedGrams } : {}),
      })),
    };

    const rpc = supabaseAdmin.rpc as unknown as (
      fn: string,
      args: Record<string, unknown>,
    ) => Promise<{ data: unknown; error: { code?: string; message?: string } | null }>;

    // Fase 23: wrapper com fulfillment/token/fingerprint. Sem a 0014,
    // fallback honesto abaixo (entrega legada; retirada indisponível).
    let checkoutMigrationApplied = true;
    let { data: res, error } = await rpc("place_order_checkout", {
      ...baseOrderArgs,
      _coupon_code: couponCode,
      _fulfillment_type: fulfillmentType,
      _delivery_instructions: data.deliveryInstructions || null,
      _substitution_preference: data.substitutionPreference,
      _guest_token_hash: guestToken ? await hashOpaqueToken(guestToken) : null,
      _checkout_fingerprint: await checkoutFingerprint({
        customerPhone: data.customerPhone,
        fulfillmentType,
        deliveryDate: data.deliveryDate,
        deliverySlot: data.deliverySlot,
        couponCode,
        items: data.items,
      }),
      _abandoned_session_key_hash: data.abandonedSessionId
        ? await sha256Hex(`nexxa-abandoned-session:${data.abandonedSessionId}`)
        : null,
    });

    if (error && isMissingCheckoutMigrationError(error)) {
      checkoutMigrationApplied = false;
      if (fulfillmentType === "pickup") {
        return {
          ok: false,
          error: "pickup_unavailable",
          message: PICKUP_UNAVAILABLE_MESSAGE,
        } as PlaceOrderResult;
      }
      // Sem as colunas da 0014, instruções/substituição não somem: vão
      // para notes (persistido e visível na operação/WhatsApp).
      const fallbackNotes = [
        data.notes,
        data.deliveryInstructions ? `Instruções: ${data.deliveryInstructions}` : "",
        data.substitutionPreference !== "contact_me"
          ? `Substituição: ${SUBSTITUTION_LABELS[data.substitutionPreference]}`
          : "",
      ]
        .filter(Boolean)
        .join(" | ")
        .slice(0, 500);
      const orderArgs = {
        ...baseOrderArgs,
        _cep: data.cep as string,
        _delivery_address: data.deliveryAddress as string,
        _notes: fallbackNotes,
      };
      // Fase 22: tenta a RPC com promoções/cupom. Fallback honesto sem a
      // migration 0013: sem cupom, vende pelo place_order legado; COM
      // cupom, erro claro de cupom indisponível — nunca simula desconto
      // nem ignora o código em silêncio. Cupom inválido na RPC é exceção
      // 'invalid_coupon:<motivo>' com rollback total (pedido não nasce).
      ({ data: res, error } = await rpc("place_order_promo", {
        ...orderArgs,
        _coupon_code: couponCode,
      }));
      if (error && isMissingPromoMigrationError(error)) {
        if (couponCode) {
          return {
            ok: false,
            error: "coupon_unavailable",
            couponError: "coupon_unavailable",
            message: COUPON_UNAVAILABLE_MESSAGE,
          } as PlaceOrderResult;
        }
        ({ data: res, error } = await rpc("place_order", orderArgs));
      }
    }
    if (error || !res) {
      const reason = couponErrorReason(error);
      if (reason) {
        return {
          ok: false,
          error: "invalid_coupon",
          couponError: reason,
          message: couponErrorMessage(reason),
        } as PlaceOrderResult;
      }
      console.error("place_order failed", error?.code, error?.message);
      throw new Error("Não foi possível registrar o pedido agora.");
    }
    const r = res as Record<string, unknown>;
    if (r["ok"] !== true) {
      const rpcError = String(r["error"] ?? "unavailable");
      return {
        ok: false,
        error: rpcError as never,
        ...(rpcError === "pickup_unavailable" ? { message: PICKUP_UNAVAILABLE_MESSAGE } : {}),
        problems: r["problems"] as never,
      } as PlaceOrderResult;
    }
    const { data: rows } = await supabaseAdmin
      .from("order_items")
      .select("product_name, quantity, unit_price")
      .eq("order_id", String(r["id"]));
    const duplicate = Boolean(r["duplicate"]);
    return {
      ok: true,
      items: (rows ?? []).map((x) => ({
        name: x.product_name,
        qty: x.quantity,
        unitPrice: Number(x.unit_price),
      })),
      duplicate,
      id: String(r["id"]),
      orderNumber: String(r["order_number"]),
      subtotal: Number(r["subtotal"]),
      deliveryFee: Number(r["delivery_fee"]),
      discount: Number(r["discount"]),
      total: Number(r["total"]),
      couponCode: (r["coupon_code"] as string | null) ?? couponCode,
      promotions: Array.isArray(r["promotions"])
        ? (r["promotions"] as Record<string, unknown>[]).map((promo) => ({
            promotionId: (promo["promotion_id"] as string | null) ?? null,
            name: String(promo["name"] ?? ""),
            type: String(promo["type"] ?? ""),
            couponCode: (promo["coupon_code"] as string | null) ?? null,
            discountCents: Number(promo["discount_cents"] ?? 0),
          }))
        : undefined,
      fulfillmentType: (r["fulfillment_type"] as FulfillmentType | undefined) ?? fulfillmentType,
      deliveryInstructions: data.deliveryInstructions,
      substitutionPreference: data.substitutionPreference,
      // Token uma única vez: só pedido novo, visitante e com a 0014
      // gravando o hash. Retry/legado nunca (re)emite.
      ...(guestToken && !duplicate && checkoutMigrationApplied && r["guest_token_set"] === true
        ? { guestToken }
        : {}),
      checkoutMigrationApplied,
    };
  });
