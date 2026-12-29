import { createServerFn } from "@tanstack/react-start";
import { getRequestHeader } from "@tanstack/react-start/server";
import { z } from "zod";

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
        | "below_minimum";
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

    const { data: res, error } = await supabaseAdmin.rpc("place_order", {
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
    });
    if (error || !res) {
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
    };
  });
