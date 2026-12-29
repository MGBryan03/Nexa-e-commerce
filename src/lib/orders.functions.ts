import { createServerFn } from "@tanstack/react-start";
import { getRequestHeader } from "@tanstack/react-start/server";
import { z } from "zod";
import {
  COUPON_UNAVAILABLE_MESSAGE,
  couponCodeSchema,
  couponErrorMessage,
  couponErrorReason,
  isMissingPromoMigrationError,
  normalizeCouponCode,
} from "@/lib/promo-schemas";

const placeOrderSchema = z.object({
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
  cep: z
    .string()
    .trim()
    .regex(/^\d{5}-?\d{3}$/),
  deliveryAddress: z.string().trim().min(8).max(400),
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
  items: z
    .array(
      z
        .object({
          productId: z.string().min(1).max(80),
          quantity: z.number().int().min(1).max(999),
          /**
           * Fase 17 (opcionais): variação escolhida e, em produto por peso,
           * as gramas estimadas POR unidade/pacote (`quantity` = nº de
           * pacotes). Preço, estoque e snapshot são resolvidos no banco
           * (`place_order`); o navegador nunca informa preço.
           */
          variantId: z.string().min(1).max(80).optional(),
          estimatedGrams: z.number().int().min(1).max(1_000_000).optional(),
        })
        .strip(),
    )
    .min(1)
    .max(200),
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
        | "coupon_unavailable";
      /** Fase 22: motivo/mensagem do cupom recusado, quando error é de cupom. */
      couponError?: string;
      message?: string;
      problems?: {
        product_id: string;
        variant_id?: string;
        reason: string;
        available?: number;
      }[];
    };

/** Registra o pedido: o servidor recalcula preços, estoque, frete e capacidade da faixa. */
export const placeOrder = createServerFn({ method: "POST" })
  .inputValidator((data: PlaceOrderInput) => placeOrderSchema.parse(data))
  .handler(async ({ data }): Promise<PlaceOrderResult> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    // Cliente com conta: o token é verificado aqui; nunca confiamos em um user_id enviado.
    let userId: string | null = null;
    const auth = getRequestHeader("authorization");
    if (auth?.startsWith("Bearer ")) {
      const { data: u } = await supabaseAdmin.auth.getUser(auth.slice(7));
      userId = u.user?.id ?? null;
    }

    const couponCode = normalizeCouponCode(data.couponCode);
    const orderArgs = {
      _idempotency_key: data.idempotencyKey,
      _user_id: userId as string,
      _customer_name: data.customerName,
      _customer_phone: data.customerPhone,
      _cep: data.cep,
      _delivery_address: data.deliveryAddress,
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

    // Fase 22: tenta a RPC com promoções/cupom. Fallback honesto sem a
    // migration 0013: sem cupom, vende pelo place_order legado; COM cupom,
    // erro claro de cupom indisponível — nunca simula desconto nem ignora
    // o código em silêncio. Cupom inválido na RPC é exceção
    // 'invalid_coupon:<motivo>' com rollback total (pedido não nasce).
    const rpc = supabaseAdmin.rpc as unknown as (
      fn: string,
      args: Record<string, unknown>,
    ) => Promise<{ data: unknown; error: { code?: string; message?: string } | null }>;
    let { data: res, error } = await rpc("place_order_promo", {
      ...orderArgs,
      _coupon_code: couponCode,
    });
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
      return {
        ok: false,
        error: (r["error"] ?? "unavailable") as never,
        problems: r["problems"] as never,
      } as PlaceOrderResult;
    }
    const { data: rows } = await supabaseAdmin
      .from("order_items")
      .select("product_name, quantity, unit_price")
      .eq("order_id", String(r["id"]));
    return {
      ok: true,
      items: (rows ?? []).map((x) => ({
        name: x.product_name,
        qty: x.quantity,
        unitPrice: Number(x.unit_price),
      })),
      duplicate: Boolean(r["duplicate"]),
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
    };
  });
