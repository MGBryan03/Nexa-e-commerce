import { z } from "zod";
import {
  MAX_RESERVATION_TTL_SECONDS,
  MIN_RESERVATION_TTL_SECONDS,
  STOCK_MOVEMENT_TYPES,
  STOCK_QTY_MAX,
  UNKNOWN_STOCK_POLICIES,
  roundStockQty,
} from "@/lib/stock-core";

/**
 * Fase 20 — validação das entradas do módulo de estoque.
 *
 * Como em media-schemas.ts, os esquemas são .strict(): campo
 * desconhecido é erro, nunca descartado em silêncio — estoque mexe em
 * saldo e um campo ignorado (ex.: store_id errado) viraria ajuste na
 * loja errada. Os aliases que o painel envia (type/kind, code,
 * counted_quantity, restock…) são campos explícitos do esquema, não
 * exceção ao strict. Quantidades aceitam fração (venda por peso) com
 * no máximo 3 casas decimais (grama/ml), como o numeric(14,3) da 0011.
 *
 * Idempotência: obrigatória na reserva de checkout; nas operações do
 * painel é opcional (o servidor gera uma chave quando ausente — retry
 * sem chave pode movimentar de novo, por isso a UI deve enviar).
 */

const productId = z
  .string()
  .trim()
  .min(1, "Informe o produto.")
  .max(80)
  .regex(/^[A-Za-z0-9_-]+$/, "Código do produto: só letras, números, hífen ou sublinhado.");
const variantId = productId.nullable().optional();
const storeId = z.string().uuid("Loja inválida.").nullable().optional();
const uuid = z.string().uuid("Identificador inválido.");
const dateOnly = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Data deve ser AAAA-MM-DD.")
  .refine((d) => !Number.isNaN(new Date(`${d}T00:00:00Z`).getTime()), "Data inválida.");
const reason = z
  .string()
  .trim()
  .min(3, "Informe o motivo (mínimo 3 caracteres).")
  .max(500, "Motivo muito longo.");
const idempotencyKey = z
  .string()
  .trim()
  .min(8, "Chave de idempotência muito curta.")
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, "Chave de idempotência inválida.");

/** Quantidade fracionada: finita, teto são e no máximo 3 casas. */
const qtyBase = z
  .number({ invalid_type_error: "Quantidade inválida." })
  .finite("Quantidade inválida.")
  .min(-STOCK_QTY_MAX, "Quantidade fora do limite.")
  .max(STOCK_QTY_MAX, "Quantidade fora do limite.");
const maxDecimals = (v: number) => roundStockQty(v) === v;
const qty = qtyBase.refine(maxDecimals, "Quantidade com no máximo 3 casas decimais.");
const qtyNonNegative = qtyBase
  .min(0, "Quantidade não pode ser negativa.")
  .refine(maxDecimals, "Quantidade com no máximo 3 casas decimais.");
const qtyPositive = qtyBase
  .positive("Quantidade deve ser maior que zero.")
  .refine(maxDecimals, "Quantidade com no máximo 3 casas decimais.");

// ---------------------------------------------------------------------------
// Consultas
// ---------------------------------------------------------------------------

export const getStockOverviewSchema = z
  .object({
    store_id: storeId,
    search: z.string().trim().max(120).optional(),
    status: z.enum(["all", "ok", "low", "out", "unknown"]).default("all"),
    limit: z.number().int().min(1).max(1000).default(500),
    offset: z.number().int().min(0).max(100000).default(0),
  })
  .strict();

export const listStockMovementsSchema = z
  .object({
    store_id: storeId,
    product_id: productId.optional(),
    movement_type: z.enum(STOCK_MOVEMENT_TYPES).optional(),
    from: z.string().datetime({ offset: true }).or(dateOnly).optional(),
    to: z.string().datetime({ offset: true }).or(dateOnly).optional(),
    limit: z.number().int().min(1).max(500).default(100),
    offset: z.number().int().min(0).max(100000).default(0),
  })
  .strict()
  .refine((d) => !d.from || !d.to || d.from <= d.to, {
    message: "Período inválido: início depois do fim.",
    path: ["from"],
  });

export const listStockLotsSchema = z
  .object({
    store_id: storeId,
    product_id: productId.optional(),
    status: z.enum(["active", "blocked", "expired", "depleted"]).optional(),
    /** Só lotes que vencem em até N dias (inclui já vencidos). */
    expiring_within_days: z.number().int().min(0).max(3650).optional(),
    limit: z.number().int().min(1).max(500).default(100),
    offset: z.number().int().min(0).max(100000).default(0),
  })
  .strict();

// ---------------------------------------------------------------------------
// Ajuste manual
// ---------------------------------------------------------------------------

/**
 * Tipos manuais do painel (ledger 0011): entry/adjustment/loss/block/
 * unblock (+ exit/expiry). Semântica da quantidade:
 * - adjustment: variação com sinal (delta), ou saldo absoluto se
 *   mode="set";
 * - entry: entrada positiva; loss/expiry/exit: saída (quantidade
 *   positiva, o servidor aplica o sinal; delta negativo também vale);
 * - block/unblock: quantidade positiva a bloquear/desbloquear
 *   (não muda o físico, só o disponível).
 */
export const STOCK_ADJUST_TYPES = [
  "entry",
  "adjustment",
  "loss",
  "expiry",
  "exit",
  "block",
  "unblock",
] as const;
export type StockAdjustType = (typeof STOCK_ADJUST_TYPES)[number];

export const adjustStockSchema = z
  .object({
    product_id: productId,
    variant_id: variantId,
    store_id: storeId,
    movement_type: z.enum(STOCK_ADJUST_TYPES).optional(),
    /** Aliases do painel para movement_type. */
    type: z.enum(STOCK_ADJUST_TYPES).optional(),
    kind: z.enum(STOCK_ADJUST_TYPES).optional(),
    /** "set" = saldo contado (absoluto, só adjustment); "delta" = variação. */
    mode: z.enum(["set", "delta"]).optional(),
    quantity: qty.optional(),
    /** Variação com sinal já calculada (painel manda junto em entry/loss/adjustment). */
    delta: qty.optional(),
    reason,
    lot_id: uuid.nullable().optional(),
    idempotency_key: idempotencyKey.optional(),
  })
  .strict()
  .superRefine((d, ctx) => {
    const type = d.movement_type ?? d.type ?? d.kind ?? "adjustment";
    const quantity = d.quantity ?? d.delta;
    if (quantity === undefined)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Informe a quantidade.",
        path: ["quantity"],
      });
    else if (quantity === 0)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Quantidade igual a zero não movimenta estoque.",
        path: ["quantity"],
      });
    else if (d.mode === "set" && quantity < 0)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Saldo contado (set) não pode ser negativo.",
        path: ["quantity"],
      });
    else if (type !== "adjustment" && d.mode === "set")
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Saldo absoluto (set) só vale para ajuste manual.",
        path: ["mode"],
      });
    else if (
      (type === "entry" || type === "block" || type === "unblock") &&
      quantity < 0 &&
      d.delta === undefined
    )
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Quantidade negativa só no ajuste manual; nos demais tipos informe valor positivo.",
        path: ["quantity"],
      });
  });

// ---------------------------------------------------------------------------
// Lotes
// ---------------------------------------------------------------------------

export const saveStockLotSchema = z
  .object({
    /** Ausente = lote novo; presente = edição do lote existente. */
    id: uuid.optional(),
    product_id: productId,
    variant_id: variantId,
    store_id: storeId,
    lot_code: z.string().trim().min(1, "Informe o código do lote.").max(80).optional(),
    /** Alias do painel para lot_code. */
    code: z.string().trim().min(1).max(80).optional(),
    quantity: qtyNonNegative,
    expires_at: dateOnly.nullable().optional(),
    /** Alias do painel para expires_at (coluna expires_on na 0011). */
    expiry_date: dateOnly.nullable().optional(),
    received_at: dateOnly
      .or(z.string().datetime({ offset: true }))
      .nullable()
      .optional(),
    supplier: z.string().trim().max(160).nullable().optional(),
    status: z.enum(["active", "blocked", "expired", "depleted"]).default("active"),
    notes: z.string().trim().max(500).nullable().optional(),
  })
  .strict()
  .superRefine((d, ctx) => {
    if (!d.lot_code && !d.code)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Informe o código do lote.",
        path: ["lot_code"],
      });
    const expires = d.expires_at ?? d.expiry_date;
    const received = d.received_at?.slice(0, 10);
    if (received && expires && received > expires)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Validade anterior ao recebimento.",
        path: ["expires_at"],
      });
  });

// ---------------------------------------------------------------------------
// Configurações (stock_settings singleton da 0011)
// ---------------------------------------------------------------------------

/**
 * Policy do painel (allow/warn/block) é aceita e traduzida no
 * servidor: allow/warn → "confirm" (vende desconhecido com
 * confirmação; o banco não tem venda livre sem confirmação),
 * block → "unavailable". Valores do banco passam direto.
 */
export const updateStockSettingsSchema = z
  .object({
    store_id: storeId,
    unknown_stock_policy: z.enum([...UNKNOWN_STOCK_POLICIES, "allow", "warn", "block"]).optional(),
    unknownStockPolicy: z.enum([...UNKNOWN_STOCK_POLICIES, "allow", "warn", "block"]).optional(),
    reservation_ttl_minutes: z
      .number()
      .int()
      .min(1, "TTL da reserva: mínimo 1 minuto.")
      .max(10080, "TTL da reserva: máximo 7 dias (10080 minutos).")
      .optional(),
    reservationTtlMinutes: z.number().int().min(1).max(10080).optional(),
    erp_source_of_truth: z.enum(["nexxa", "nexapdv", "manual", "erp"]).optional(),
    stock_source_of_truth: z.enum(["nexxa", "nexapdv", "manual", "erp"]).optional(),
    source_of_truth: z.enum(["nexxa", "nexapdv", "manual", "erp"]).optional(),
    allow_local_adjustments: z.boolean().optional(),
  })
  .strict()
  .refine(
    (d) =>
      d.unknown_stock_policy !== undefined ||
      d.unknownStockPolicy !== undefined ||
      d.reservation_ttl_minutes !== undefined ||
      d.reservationTtlMinutes !== undefined ||
      d.erp_source_of_truth !== undefined ||
      d.stock_source_of_truth !== undefined ||
      d.source_of_truth !== undefined ||
      d.allow_local_adjustments !== undefined,
    { message: "Informe ao menos uma configuração para alterar." },
  );

// ---------------------------------------------------------------------------
// Inventário (contagem)
// ---------------------------------------------------------------------------

export const startInventoryCountSchema = z
  .object({
    store_id: storeId,
    scope: z.enum(["all", "category", "products"]).default("all"),
    category_slug: z
      .string()
      .regex(/^[a-z0-9-]+$/, "Departamento inválido.")
      .optional(),
    product_ids: z.array(productId).min(1).max(500).optional(),
    notes: z.string().trim().max(1000).optional(),
  })
  .strict()
  .superRefine((d, ctx) => {
    if (d.scope === "category" && !d.category_slug)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Escolha o departamento da contagem.",
        path: ["category_slug"],
      });
    if (d.scope === "products" && !d.product_ids?.length)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Escolha ao menos um produto para contar.",
        path: ["product_ids"],
      });
    if (d.product_ids && new Set(d.product_ids).size !== d.product_ids.length)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Produto repetido na contagem.",
        path: ["product_ids"],
      });
  });

const inventoryCountItemSchema = z
  .object({
    product_id: productId,
    variant_id: variantId,
    counted_qty: qtyNonNegative.optional(),
    /** Aliases do painel para counted_qty. */
    counted_quantity: qtyNonNegative.optional(),
    counted: qtyNonNegative.optional(),
    /** Esperado visto na tela (informativo; o servidor relê o saldo). */
    expected_quantity: qtyNonNegative.nullable().optional(),
    lot_code: z.string().trim().min(1).max(80).nullable().optional(),
  })
  .strict()
  .refine(
    (d) =>
      d.counted_qty !== undefined || d.counted_quantity !== undefined || d.counted !== undefined,
    {
      message: "Informe a quantidade contada.",
      path: ["counted_qty"],
    },
  );

export const submitInventoryCountSchema = z
  .object({
    /** Ausente = o servidor abre a contagem neste envio. */
    count_id: uuid.optional(),
    /** Alias do painel para count_id. */
    id: uuid.optional(),
    store_id: storeId,
    items: z
      .array(inventoryCountItemSchema)
      .min(1, "Informe ao menos um item contado.")
      .max(500, "Máximo de 500 itens por envio."),
    /** true (padrão) fecha a contagem e acerta saldos; false grava parcial. */
    finalize: z.boolean().default(true),
    reason: reason.optional(),
    idempotency_key: idempotencyKey.optional(),
  })
  .strict()
  .superRefine((d, ctx) => {
    const keys = d.items.map((i) => `${i.product_id}:${i.variant_id ?? ""}`);
    if (new Set(keys).size !== keys.length)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Produto repetido na contagem.",
        path: ["items"],
      });
  });

// ---------------------------------------------------------------------------
// Importação CSV de ajustes
// ---------------------------------------------------------------------------

/** Linha já parseada pelo core na tela (alternativa ao texto CSV). */
const stockImportRowSchema = z
  .object({
    line: z.number().int().min(1).max(100000).optional(),
    product_id: productId.nullable().optional(),
    sku: z.string().trim().min(1).max(80).nullable().optional(),
    ean: z
      .string()
      .regex(/^(?:\d{8}|\d{12}|\d{13}|\d{14})$/, "EAN/GTIN deve ter 8, 12, 13 ou 14 dígitos.")
      .nullable()
      .optional(),
    quantity: qty,
    mode: z.enum(["set", "delta"]).default("set"),
    reason: z.string().trim().max(500).nullable().optional(),
    lot_code: z.string().trim().min(1).max(80).nullable().optional(),
    expires_at: dateOnly.nullable().optional(),
  })
  .strict()
  .superRefine((d, ctx) => {
    if (!d.product_id && !d.sku && !d.ean)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Informe product_id, sku ou ean.",
        path: ["product_id"],
      });
    if (d.mode === "set" && d.quantity < 0)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Saldo contado (set) não pode ser negativo.",
        path: ["quantity"],
      });
    if (d.mode === "delta" && d.quantity === 0)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Ajuste (delta) igual a zero não movimenta estoque.",
        path: ["quantity"],
      });
  });

export const importStockAdjustmentsSchema = z
  .object({
    /** Texto CSV (o servidor reparseia com o core). */
    text: z.string().min(1, "CSV vazio.").max(1_000_000, "CSV excede o limite de 1 MB.").optional(),
    /** Linhas do preview da tela (parseStockCsv); o servidor revalida e resolve. */
    rows: z.array(stockImportRowSchema).min(1).max(500).optional(),
    store_id: storeId,
    /**
     * "preview" só resolve/valida no servidor, sem aplicar;
     * "confirm" (padrão) aplica linha a linha via adjust_stock.
     */
    mode: z.enum(["preview", "confirm"]).default("confirm"),
    reason: reason.default("Importação de estoque via CSV"),
    /** Chave do lote; a idempotência de cada linha deriva dela. */
    idempotency_key: idempotencyKey.optional(),
  })
  .strict()
  .refine((d) => !!d.text || !!d.rows?.length, {
    message: "Envie o texto do CSV ou as linhas do preview.",
    path: ["text"],
  });

// ---------------------------------------------------------------------------
// Devolução autorizada (pedido entregue; servidor valida o status)
// ---------------------------------------------------------------------------

const returnItemSchema = z
  .object({
    product_id: productId,
    variant_id: variantId,
    quantity: qtyPositive,
  })
  .strict();

export const authorizeStockReturnSchema = z
  .object({
    /** UUID do pedido ou número do pedido (o servidor resolve). */
    order_id: z.string().trim().min(1).max(80).optional(),
    order_number: z.string().trim().min(1).max(80).optional(),
    order_item_id: uuid.nullable().optional(),
    /** Item único (alternativa a items). */
    product_id: productId.optional(),
    variant_id: variantId,
    quantity: qtyPositive.optional(),
    /** Itens devolvidos; ausente = itens do pedido, conforme o servidor. */
    items: z.array(returnItemSchema).min(1).max(100).optional(),
    store_id: storeId,
    /** true = volta ao físico; false = descarte (só registro). */
    restock: z.boolean().optional(),
    return_to_stock: z.boolean().optional(),
    condition: z.enum(["resellable", "damaged", "expired"]).optional(),
    reason,
    idempotency_key: idempotencyKey.optional(),
  })
  .strict()
  .superRefine((d, ctx) => {
    if (!d.order_id && !d.order_number)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Informe o pedido entregue.",
        path: ["order_id"],
      });
    if ((d.product_id === undefined) !== (d.quantity === undefined))
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Informe produto e quantidade juntos.",
        path: ["product_id"],
      });
    if (d.items) {
      const keys = d.items.map((i) => `${i.product_id}:${i.variant_id ?? ""}`);
      if (new Set(keys).size !== keys.length)
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Produto repetido na devolução.",
          path: ["items"],
        });
    }
  });

// ---------------------------------------------------------------------------
// Reserva de checkout (usuário autenticado, não só admin)
// ---------------------------------------------------------------------------

const reserveItemSchema = z
  .object({
    product_id: productId,
    variant_id: variantId,
    quantity: qtyPositive,
    /** Confirmação explícita p/ estoque desconhecido (policy confirm). */
    unknown_stock_confirmed: z.boolean().default(false),
  })
  .strict();

export const reserveStockSchema = z
  .object({
    items: z
      .array(reserveItemSchema)
      .min(1, "Informe ao menos um item para reservar.")
      .max(100, "Máximo de 100 itens por reserva."),
    store_id: storeId,
    /** Identifica o checkout dono da reserva (checkout_key na 0011). */
    checkout_id: z.string().trim().min(1).max(200).nullable().optional(),
    checkout_key: z.string().trim().min(1).max(200).nullable().optional(),
    ttl_seconds: z
      .number()
      .int()
      .min(MIN_RESERVATION_TTL_SECONDS, "Reserva mínima: 1 minuto.")
      .max(MAX_RESERVATION_TTL_SECONDS, "Reserva máxima: 24 horas.")
      .optional(),
    ttl_minutes: z.number().int().min(1).max(10080).optional(),
    idempotency_key: idempotencyKey,
  })
  .strict()
  .superRefine((d, ctx) => {
    const keys = d.items.map((i) => `${i.product_id}:${i.variant_id ?? ""}`);
    if (new Set(keys).size !== keys.length)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Produto repetido na reserva; some as quantidades.",
        path: ["items"],
      });
  });

export const releaseStockReservationSchema = z
  .object({
    reservation_id: uuid.optional(),
    checkout_id: z.string().trim().min(1).max(200).optional(),
    checkout_key: z.string().trim().min(1).max(200).optional(),
    reason: z.string().trim().max(200).optional(),
    idempotency_key: idempotencyKey.optional(),
  })
  .strict()
  .refine((d) => !!d.reservation_id || !!d.checkout_id || !!d.checkout_key, {
    message: "Informe a reserva ou o checkout para liberar.",
  });

// Tipos de entrada (para a UI montar as chamadas sem adivinhar).
export type GetStockOverviewInput = z.input<typeof getStockOverviewSchema>;
export type ListStockMovementsInput = z.input<typeof listStockMovementsSchema>;
export type ListStockLotsInput = z.input<typeof listStockLotsSchema>;
export type AdjustStockInput = z.input<typeof adjustStockSchema>;
export type SaveStockLotInput = z.input<typeof saveStockLotSchema>;
export type UpdateStockSettingsInput = z.input<typeof updateStockSettingsSchema>;
export type StartInventoryCountInput = z.input<typeof startInventoryCountSchema>;
export type SubmitInventoryCountInput = z.input<typeof submitInventoryCountSchema>;
export type ImportStockAdjustmentsInput = z.input<typeof importStockAdjustmentsSchema>;
export type AuthorizeStockReturnInput = z.input<typeof authorizeStockReturnSchema>;
export type ReserveStockInput = z.input<typeof reserveStockSchema>;
export type ReleaseStockReservationInput = z.input<typeof releaseStockReservationSchema>;
