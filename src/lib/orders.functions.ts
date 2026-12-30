import { createServerFn } from "@tanstack/react-start";
import { redactForLog } from "@/lib/security-core";
import { z } from "zod";
import {
  checkoutFingerprint,
  checkoutItemSchema,
  checkCheckoutRateLimit,
  fulfillmentTypeSchema,
  generateOpaqueToken,
  hashOpaqueToken,
  isMissingCheckoutMigrationError,
  loadPaymentMethodConfig,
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
  isMissingLoyaltyMigrationError,
  LOYALTY_UNAVAILABLE_MESSAGE,
  loyaltyErrorCode,
  loyaltyErrorMessage,
} from "@/lib/loyalty-checkout";
import {
  COUPON_UNAVAILABLE_MESSAGE,
  couponCodeSchema,
  couponErrorMessage,
  couponErrorReason,
  isMissingPromoMigrationError,
  normalizeCouponCode,
} from "@/lib/promo-schemas";
import {
  enabledPresencialPaymentMethods,
  validatePresencialPaymentMethod,
  type CheckoutPaymentMethod,
} from "@/lib/payment-checkout";
import { unknownStockProblemMessage } from "@/lib/checkout-stock";
import { resolveSingleStoreId } from "@/lib/store-resolver";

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
    /**
     * Fase 32 (opcional, só cliente logado): pontos a resgatar e/ou
     * recompensa escolhida. Só a intenção vai ao servidor — saldo, teto,
     * mínimo e desconto são recalculados na RPC place_order_loyalty.
     * Ausente/0 = pedido sem fidelidade, fluxo atual intacto.
     */
    loyaltyPoints: z.number().int().min(0).max(1_000_000).default(0),
    rewardId: z.string().uuid().nullable().optional(),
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
      /** Itens exatamente como gravados no servidor, com variação/peso. */
      items: {
        name: string;
        qty: number;
        unitPrice: number;
        subtotal: number;
        variantId: string | null;
        variantName: string | null;
        saleMode: string;
        estimatedGrams: number | null;
        productUnit: string | null;
      }[];
      /** Rótulo gravado/configurado do método presencial, quando escolhido. */
      paymentMethodLabel?: string | null;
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
      /** Fase 32: resgate efetivamente aplicado pelo servidor, quando houve. */
      loyaltyPoints?: number;
      loyaltyDiscountCents?: number;
      rewardId?: string | null;
      /** Fase 23: como o pedido será entregue/retirado, como gravado. */
      fulfillmentType: FulfillmentType;
      deliveryInstructions: string;
      substitutionPreference: SubstitutionPreference;
      /**
       * Token de acompanhamento do visitante, devolvido UMA vez (só o
       * SHA-256 fica no banco). Ausente p/ cliente logado e sem a
       * migration 0014. Em retry idempotente com fingerprint igual, a
       * RPC rotaciona o hash p/ o token desta chamada (0034) e ele é
       * emitido aqui — o token da tentativa original morre.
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
        | "invalid_checkout"
        | "loyalty_unavailable"
        | "loyalty_insufficient"
        | "loyalty_reward_unavailable"
        | "loyalty_invalid"
        | "orders_paused"
        | "payment_method_unavailable";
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

export interface CheckoutPaymentMethodsResult {
  ok: boolean;
  methods: CheckoutPaymentMethod[];
  message?: string;
}

/**
 * Métodos presenciais habilitados em payment_methods_config. Fica neste
 * módulo (já importado pelo checkout) para não puxar checkout.functions,
 * que usa headers de servidor, para o bundle do cliente. Erro de leitura
 * devolve ok=false, sem fallback estático.
 */
export const getCheckoutPaymentMethods = createServerFn({ method: "GET" }).handler(
  async (): Promise<CheckoutPaymentMethodsResult> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const storeId = await resolveSingleStoreId(supabaseAdmin).catch(() => null);
    if (!storeId)
      return {
        ok: false,
        methods: [],
        message: "Não foi possível carregar as formas de pagamento agora. Tente de novo.",
      };
    const { rows, error } = await loadPaymentMethodConfig(supabaseAdmin, storeId);
    if (error) {
      console.error("[checkout] payment methods", error.code, redactForLog(error.message));
      return {
        ok: false,
        methods: [],
        message: "Não foi possível carregar as formas de pagamento agora. Tente de novo.",
      };
    }
    return { ok: true, methods: enabledPresencialPaymentMethods(rows, storeId) };
  },
);

export const placeOrder = createServerFn({ method: "POST" })
  .inputValidator((data: PlaceOrderInput) => placeOrderSchema.parse(data))
  .handler(async ({ data }): Promise<PlaceOrderResult> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    // Cliente com conta: o token é verificado aqui; nunca confiamos em um user_id enviado.
    const userId = await resolveCheckoutUserId(supabaseAdmin);
    const fulfillmentType = data.fulfillmentType;
    const couponCode = normalizeCouponCode(data.couponCode);
    const phoneDigits = data.customerPhone.replace(/\D/g, "");
    const loyaltyPoints = data.loyaltyPoints ?? 0;
    const rewardId = data.rewardId ?? null;
    const loyaltyRequested = loyaltyPoints > 0 || !!rewardId;
    // Resgate é da conta: visitante nunca resgata (UI nem mostra o seletor).
    if (loyaltyRequested && !userId) {
      return {
        ok: false,
        error: "loyalty_unavailable",
        message: "Entre na sua conta para usar pontos ou recompensa neste pedido.",
      } as PlaceOrderResult;
    }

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

    // Escopo da loja única resolvido no servidor: sem loja, não vende
    // (fail-closed) em vez de aceitar método/produto de outra loja.
    const storeId = await resolveSingleStoreId(supabaseAdmin).catch(() => null);
    if (!storeId) return { ok: false, error: "unavailable" } as PlaceOrderResult;

    // Retry idempotente: pedido já criado volta como está, sem passar
    // pela checagem de preço atual (o snapshot gravado é a verdade).
    const { data: existingOrder } = await supabaseAdmin
      .from("orders")
      .select("id")
      .eq("idempotency_key", data.idempotencyKey)
      .maybeSingle();

    let paymentMethodLabel: string | null = null;
    if (!existingOrder) {
      // Pagamento presencial é configuração do banco, não lista estática:
      // método desativado no painel é recusado aqui, antes de criar pedido.
      // `null` segue válido como "combinar com a loja na confirmação".
      if (data.paymentMethod != null) {
        const paymentConfig = await loadPaymentMethodConfig(supabaseAdmin, storeId);
        if (paymentConfig.error) {
          console.error(
            "[checkout] payment config",
            paymentConfig.error.code,
            redactForLog(paymentConfig.error.message),
          );
          return {
            ok: false,
            error: "payment_method_unavailable",
            message:
              "Não foi possível confirmar as formas de pagamento agora. Tente de novo em instantes.",
          } as PlaceOrderResult;
        }
        const paymentValidation = validatePresencialPaymentMethod(
          data.paymentMethod,
          paymentConfig.rows,
          storeId,
        );
        if (!paymentValidation.ok) {
          return {
            ok: false,
            error: paymentValidation.error,
            message: paymentValidation.message,
          } as PlaceOrderResult;
        }
        paymentMethodLabel =
          enabledPresencialPaymentMethods(paymentConfig.rows, storeId).find(
            (method) => method.id === data.paymentMethod,
          )?.label ?? null;
      }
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
        storeId,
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
        ...(i.unknownStockConfirmed ? { unknown_stock_confirmed: true } : {}),
      })),
    };

    const rpc = supabaseAdmin.rpc as unknown as (
      fn: string,
      args: Record<string, unknown>,
    ) => Promise<{ data: unknown; error: { code?: string; message?: string } | null }>;

    const checkoutArgs = {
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
        paymentMethod: data.paymentMethod,
        items: data.items,
      }),
      _abandoned_session_key_hash: data.abandonedSessionId
        ? await sha256Hex(`nexxa-abandoned-session:${data.abandonedSessionId}`)
        : null,
    };

    // Fase 32: com resgate pedido, só a RPC de fidelidade cria o pedido
    // (args do checkout + pontos/recompensa, mesma transação). Sem a
    // migration, erro honesto loyalty_unavailable — NUNCA cai para o fluxo
    // sem desconto ignorando o resgate em silêncio. Sem resgate, o fluxo
    // atual (checkout/promo/legado) segue exatamente como antes.
    let checkoutMigrationApplied = true;
    let res: unknown;
    let error: { code?: string; message?: string } | null;
    if (loyaltyRequested) {
      ({ data: res, error } = await rpc("place_order_loyalty", {
        ...checkoutArgs,
        _loyalty_points: loyaltyPoints,
        _reward_id: rewardId,
      }));
      if (error && isMissingLoyaltyMigrationError(error)) {
        return {
          ok: false,
          error: "loyalty_unavailable",
          message: LOYALTY_UNAVAILABLE_MESSAGE,
        } as PlaceOrderResult;
      }
    } else {
      // Fase 23: wrapper com fulfillment/token/fingerprint. Sem a 0014,
      // fallback honesto abaixo (entrega legada; retirada indisponível).
      ({ data: res, error } = await rpc("place_order_checkout", checkoutArgs));
    }

    if (!loyaltyRequested && error && isMissingCheckoutMigrationError(error)) {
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
      const loyaltyCode = loyaltyRequested ? loyaltyErrorCode(error?.message) : null;
      if (loyaltyCode) {
        return {
          ok: false,
          error: loyaltyCode,
          message: loyaltyErrorMessage(loyaltyCode),
        } as PlaceOrderResult;
      }
      if (error?.message?.includes("orders_paused")) {
        // 0036: pausa da loja; a mensagem depois do prefixo é a da loja.
        const storeMessage = error.message
          .slice(error.message.indexOf("orders_paused:") + "orders_paused:".length)
          .trim()
          .slice(0, 300);
        return {
          ok: false,
          error: "orders_paused",
          message: storeMessage || "A loja está temporariamente sem aceitar pedidos novos.",
        } as PlaceOrderResult;
      }
      if (error?.message?.includes("tenant_limit_exceeded")) {
        return {
          ok: false,
          error: "unavailable",
          message: "A loja atingiu o limite de pedidos do plano neste mês. Fale com a loja.",
        } as PlaceOrderResult;
      }
      const reason = couponErrorReason(error);
      if (reason) {
        return {
          ok: false,
          error: "invalid_coupon",
          couponError: reason,
          message: couponErrorMessage(reason),
        } as PlaceOrderResult;
      }
      console.error("place_order failed", error?.code, redactForLog(error?.message));
      throw new Error("Não foi possível registrar o pedido agora.");
    }
    const r = res as Record<string, unknown>;
    if (r["ok"] !== true) {
      const rpcError = String(r["error"] ?? "unavailable");
      const loyaltyCode = loyaltyErrorCode(rpcError);
      return {
        ok: false,
        error: (loyaltyCode ?? rpcError) as never,
        ...(rpcError === "pickup_unavailable" ? { message: PICKUP_UNAVAILABLE_MESSAGE } : {}),
        ...(loyaltyCode ? { message: loyaltyErrorMessage(loyaltyCode) } : {}),
        ...(unknownStockProblemMessage(r["problems"] as never)
          ? { message: unknownStockProblemMessage(r["problems"] as never) as string }
          : {}),
        problems: r["problems"] as never,
      } as PlaceOrderResult;
    }
    const { data: rows } = await supabaseAdmin
      .from("order_items")
      .select(
        "product_name, product_unit, quantity, unit_price, subtotal, variant_id, variant_name, sale_mode, estimated_grams",
      )
      .eq("order_id", String(r["id"]));
    const duplicate = Boolean(r["duplicate"]);
    return {
      ok: true,
      items: (rows ?? []).map((x) => ({
        name: x.product_name,
        qty: x.quantity,
        unitPrice: Number(x.unit_price),
        subtotal: Number(x.subtotal),
        variantId: x.variant_id ?? null,
        variantName: x.variant_name ?? null,
        saleMode: x.sale_mode ?? "unit",
        estimatedGrams: x.estimated_grams ?? null,
        productUnit: x.product_unit ?? null,
      })),
      duplicate,
      id: String(r["id"]),
      orderNumber: String(r["order_number"]),
      subtotal: Number(r["subtotal"]),
      deliveryFee: Number(r["delivery_fee"]),
      discount: Number(r["discount"]),
      total: Number(r["total"]),
      couponCode: (r["coupon_code"] as string | null) ?? couponCode,
      paymentMethodLabel,
      ...(r["loyalty_points"] != null || r["loyaltyPoints"] != null
        ? { loyaltyPoints: Number(r["loyalty_points"] ?? r["loyaltyPoints"]) }
        : loyaltyRequested
          ? { loyaltyPoints }
          : {}),
      ...(r["loyalty_discount_cents"] != null || r["loyaltyDiscountCents"] != null
        ? {
            loyaltyDiscountCents: Number(r["loyalty_discount_cents"] ?? r["loyaltyDiscountCents"]),
          }
        : {}),
      ...((r["reward_id"] as string | null | undefined) !== undefined ||
      (r["rewardId"] as string | null | undefined) !== undefined
        ? {
            rewardId: (r["reward_id"] as string | null) ?? (r["rewardId"] as string | null) ?? null,
          }
        : loyaltyRequested
          ? { rewardId }
          : {}),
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
      // Token uma única vez por emissão: pedido novo ou duplicate com
      // rotação confirmada pela RPC (fingerprint igual, 0034) — nunca
      // em duplicate sem rotação nem no fluxo legado.
      ...(guestToken &&
      checkoutMigrationApplied &&
      r["guest_token_set"] === true &&
      (!duplicate || r["guest_token_rotated"] === true)
        ? { guestToken }
        : {}),
      checkoutMigrationApplied,
    };
  });
