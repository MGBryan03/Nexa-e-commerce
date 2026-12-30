import { z } from "zod";
import { ORDER_STATUSES } from "@/lib/admin";
import { validateWeightConfig } from "@/lib/weight-core";

/**
 * Validação das entradas do painel administrativo. Cada esquema lista só os campos
 * que o painel pode gravar: qualquer campo extra enviado é descartado.
 */
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Data inválida.");
const money = z
  .number({ invalid_type_error: "Preço inválido." })
  .finite()
  .max(100000, "Preço muito alto.");

export const productInputSchema = z
  .object({
    id: z
      .string()
      .trim()
      .min(1, "Informe o código.")
      .max(80)
      .regex(/^[A-Za-z0-9_-]+$/, "Código: só letras, números, hífen ou sublinhado."),
    name: z.string().trim().min(2, "Informe o nome.").max(160),
    brand: z.string().trim().min(1, "Informe a marca.").max(80),
    category_slug: z.string().regex(/^[a-z0-9-]+$/, "Escolha o departamento."),
    price: money.positive("Preço deve ser maior que zero."),
    old_price: money.nullable(),
    unit: z.enum(["kg", "un", "pct"], {
      errorMap: () => ({ message: "Unidade deve ser kg, un ou pct." }),
    }),
    emoji: z.string().trim().max(16).default(""),
    image_url: z
      .string()
      .trim()
      .max(1000)
      .regex(/^https:\/\//, "A imagem precisa ser um link https.")
      .nullable()
      .or(z.literal("").transform(() => null)),
    stock: z
      .number()
      .int("Estoque inválido.")
      .min(0, "Estoque inválido.")
      .max(1_000_000)
      .nullable(),
    active: z.boolean(),
    featured: z.boolean(),
    slug: z
      .string()
      .regex(/^[a-z0-9-]{1,120}$/, "URL inválida.")
      .nullable()
      .optional(),
    sku: z.string().trim().min(1).max(80).nullable().optional(),
    ean: z
      .string()
      .regex(/^(?:\d{8}|\d{12}|\d{13}|\d{14})$/, "EAN/GTIN deve ter 8, 12, 13 ou 14 dígitos.")
      .nullable()
      .optional(),
    manufacturer: z.string().trim().max(160).nullable().optional(),
    subcategory: z.string().trim().max(100).nullable().optional(),
    short_description: z.string().trim().max(500).nullable().optional(),
    description: z.string().trim().max(5000).nullable().optional(),
    net_content: z.string().trim().max(120).nullable().optional(),
    pack_qty: z.number().int().positive().max(1000000).nullable().optional(),
    min_stock: z.number().int().min(0).max(1000000).nullable().optional(),
    ingredients: z.string().trim().max(3000).nullable().optional(),
    nutrition: z.string().trim().max(3000).nullable().optional(),
    allergens: z.string().trim().max(2000).nullable().optional(),
    origin: z.string().trim().max(160).nullable().optional(),
    storage_info: z.string().trim().max(2000).nullable().optional(),
    notes: z.string().trim().max(2000).nullable().optional(),
    images: z
      .array(
        z
          .string()
          .max(1000)
          .regex(/^https:\/\//, "Use fotos https."),
      )
      .max(5, "Máximo de 5 fotos.")
      .optional(),
    related_ids: z.array(z.string().max(80)).max(20).optional(),
    status: z.enum(["active", "inactive", "archived"]).optional(),
    // Fase 17 — loja, categoria desnormalizada, peso/volume, venda por peso, sync.
    store_id: z.string().uuid("Loja inválida.").nullable().optional(),
    category_name: z.string().trim().max(120).nullable().optional(),
    weight_value: z
      .number()
      .finite()
      .positive("Peso deve ser maior que zero.")
      .max(1000000)
      .nullable()
      .optional(),
    weight_unit: z.enum(["mg", "g", "kg"]).nullable().optional(),
    volume_value: z
      .number()
      .finite()
      .positive("Volume deve ser maior que zero.")
      .max(1000000)
      .nullable()
      .optional(),
    volume_unit: z.enum(["ml", "l"]).nullable().optional(),
    sale_mode: z.enum(["unit", "weight"]).optional(),
    price_per_kg: money.positive("Preço por kg deve ser maior que zero.").nullable().optional(),
    min_increment_grams: z.number().int().min(1).max(100000).nullable().optional(),
    default_grams: z.number().int().min(1).max(1000000).nullable().optional(),
    weight_tolerance_percent: z.number().finite().min(0).max(100).nullable().optional(),
    external_id: z.string().trim().min(1).max(120).nullable().optional(),
    external_source: z.string().trim().min(1).max(60).nullable().optional(),
    synced_at: z.string().datetime({ offset: true }).nullable().optional(),
  })
  .strip()
  .refine((p) => p.old_price == null || p.old_price > p.price, {
    message: "O preço 'de' deve ser maior que o preço atual.",
  })
  .superRefine((p, ctx) => {
    const problem = validateWeightConfig({
      saleMode: p.sale_mode ?? "unit",
      pricePerKg: p.price_per_kg ?? null,
      minIncrementGrams: p.min_increment_grams ?? null,
      defaultGrams: p.default_grams ?? null,
      weightTolerancePercent: p.weight_tolerance_percent ?? null,
    });
    if (problem)
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem, path: ["sale_mode"] });
    if ((p.weight_value == null) !== (p.weight_unit == null))
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Informe peso e unidade juntos.",
        path: ["weight_value"],
      });
    if ((p.volume_value == null) !== (p.volume_unit == null))
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Informe volume e unidade juntos.",
        path: ["volume_value"],
      });
  });

/** Variação do produto (Fase 17): preço/estoque próprios, sem custo. */
export const variantInputSchema = z
  .object({
    id: z
      .string()
      .trim()
      .min(1, "Informe o código da variação.")
      .max(80)
      .regex(/^[A-Za-z0-9_-]+$/, "Código da variação: só letras, números, hífen ou sublinhado."),
    product_id: z.string().trim().min(1).max(80),
    store_id: z.string().uuid("Loja inválida.").nullable().optional(),
    sku: z.string().trim().min(1).max(80).nullable().optional(),
    ean: z
      .string()
      .regex(/^(?:\d{8}|\d{12}|\d{13}|\d{14})$/, "EAN/GTIN deve ter 8, 12, 13 ou 14 dígitos.")
      .nullable()
      .optional(),
    name: z.string().trim().min(1, "Informe o nome da variação.").max(120),
    packaging: z.string().trim().max(80).nullable().optional(),
    size_label: z.string().trim().max(80).nullable().optional(),
    price: money.positive("Preço da variação deve ser maior que zero."),
    old_price: money.nullable().optional(),
    stock: z.number().int().min(0).max(1_000_000).nullable().optional(),
    min_stock: z.number().int().min(0).max(1_000_000).nullable().optional(),
    image_url: z
      .string()
      .trim()
      .max(1000)
      .regex(/^https:\/\//, "A imagem precisa ser um link https.")
      .nullable()
      .optional()
      .or(z.literal("").transform(() => null)),
    status: z.enum(["active", "inactive", "archived"]).optional(),
    external_id: z.string().trim().min(1).max(120).nullable().optional(),
    external_source: z.string().trim().min(1).max(60).nullable().optional(),
    synced_at: z.string().datetime({ offset: true }).nullable().optional(),
  })
  .strip()
  .refine((v) => v.old_price == null || v.old_price > v.price, {
    message: "O preço 'de' da variação deve ser maior que o preço atual.",
  });

export const saveVariantSchema = z.object({ variant: variantInputSchema, isNew: z.boolean() });
export const deleteVariantSchema = z
  .object({
    id: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(/^[A-Za-z0-9_-]+$/),
  })
  .strip();
export const listVariantsSchema = z
  .object({ product_id: z.string().trim().min(1).max(80) })
  .strip();

export const saveProductSchema = z.object({
  product: productInputSchema,
  isNew: z.boolean(),
  /**
   * Variações embutidas (opcional): quando presente, é a lista completa do
   * produto — o servidor grava as enviadas e apaga as que saíram da lista.
   * Ausente = variações não são tocadas.
   */
  variants: z.array(variantInputSchema).max(100).optional(),
});

const productId = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[A-Za-z0-9_-]+$/, "Código: só letras, números, hífen ou sublinhado.");

/** Duplicar produto: cópia controlada (sem SKU/EAN/externo/custo, nasce inativa). */
export const duplicateProductSchema = z
  .object({
    source_id: productId,
    new_id: productId,
    new_name: z.string().trim().min(2).max(160).optional(),
  })
  .strip()
  .refine((d) => d.source_id !== d.new_id, {
    message: "O novo código deve ser diferente do original.",
  });

/**
 * Edição em lote de campos seguros: status, departamento e/ou ajuste
 * percentual de preço. Estoque NÃO entra: saldo é único
 * (inventory_balances) e só muda por movimento — ajuste/contagem na
 * aba Estoque. Enviar `stock` aqui é recusado com explicação, nunca
 * aplicado em silêncio nem ignorado fingindo que salvou.
 */
export const bulkEditProductsSchema = z
  .object({
    ids: z.array(productId).min(1, "Selecione ao menos um produto.").max(500),
    status: z.enum(["active", "inactive", "archived"]).optional(),
    category_slug: z
      .string()
      .regex(/^[a-z0-9-]+$/, "Escolha o departamento.")
      .optional(),
    stock: z.number().int().min(0).max(1_000_000).nullable().optional(),
    price_adjust_percent: z
      .number()
      .finite()
      .min(-90, "Ajuste de preço mínimo: -90%.")
      .max(200, "Ajuste de preço máximo: +200%.")
      .optional(),
  })
  .strip()
  .refine((d) => d.stock === undefined, {
    message: "Estoque não se edita em lote pelo cadastro: use ajuste ou contagem na aba Estoque.",
    path: ["stock"],
  })
  .refine(
    (d) =>
      d.status !== undefined ||
      d.category_slug !== undefined ||
      d.price_adjust_percent !== undefined,
    { message: "Informe ao menos um campo para editar em lote." },
  );

/** Marca/configuração da loja (tenant white-label). */
export const storeSettingsSchema = z
  .object({
    id: z.string().uuid("Loja inválida.").optional(),
    slug: z
      .string()
      .trim()
      .regex(/^[a-z0-9-]{1,80}$/, "Slug: letras minúsculas, números e hífen."),
    name: z.string().trim().min(2, "Informe o nome da loja.").max(120),
    logo_url: z
      .string()
      .trim()
      .max(1000)
      .regex(/^https:\/\//, "A logo precisa ser um link https.")
      .nullable()
      .optional()
      .or(z.literal("").transform(() => null)),
    primary_color: z
      .string()
      .trim()
      .regex(/^#[0-9a-fA-F]{6}$/, "Cor principal no formato #RRGGBB.")
      .nullable()
      .optional()
      .or(z.literal("").transform(() => null)),
    contact_whatsapp: z
      .string()
      .trim()
      .regex(/^[0-9]{10,15}$/, "WhatsApp: só dígitos, com DDI+DDD.")
      .nullable()
      .optional()
      .or(z.literal("").transform(() => null)),
    contact_email: z
      .string()
      .trim()
      .email("E-mail inválido.")
      .max(160)
      .nullable()
      .optional()
      .or(z.literal("").transform(() => null)),
    address: z.string().trim().max(400).nullable().optional(),
    active: z.boolean().optional(),
    // 0036: pausa de pedidos novos + mensagem ao cliente.
    orders_paused: z.boolean().optional(),
    orders_paused_message: z
      .string()
      .trim()
      .max(300, "Mensagem de pausa muito longa.")
      .nullable()
      .optional()
      .or(z.literal("").transform(() => null)),
  })
  .strip();

export const getStoreSettingsSchema = z
  .object({
    slug: z
      .string()
      .trim()
      .regex(/^[a-z0-9-]{1,80}$/)
      .optional(),
  })
  .strip();

export const saveCategorySchema = z
  .object({
    slug: z
      .string()
      .trim()
      .regex(/^[a-z0-9-]{1,40}$/, "Informe o código (letras minúsculas, números e hífen)."),
    name: z.string().trim().min(1, "Informe o nome.").max(60),
    emoji: z.string().trim().min(1).max(16).default("🛒"),
    sort_order: z.number().int().min(0).max(1000),
    store_id: z.string().uuid("Loja inválida.").nullable().optional(),
    isNew: z.boolean(),
  })
  .strip();

export const listOrdersSchema = z
  .object({
    status: z.enum(ORDER_STATUSES).or(z.literal("")).optional(),
    from: date.or(z.literal("")).optional(),
    to: date.or(z.literal("")).optional(),
  })
  .strip();

export const orderIdSchema = z.object({ id: z.string().uuid("Pedido inválido.") }).strip();

export const updateOrderSchema = z
  .object({
    id: z.string().uuid("Pedido inválido."),
    status: z.enum(ORDER_STATUSES).optional(),
    internal_notes: z.string().max(2000, "Notas muito longas.").optional(),
  })
  .strip();

export const registerActualWeightSchema = z
  .object({
    item_id: z.string().uuid("Item inválido."),
    actual_grams: z.number().int().positive().max(1000000),
    approved: z.boolean().nullable().optional(),
  })
  .strip();

/**
 * Fase 28 — dashboard: período fechado (1, 7 ou 30 dias). Estrito:
 * campo extra é rejeitado (não descartado) e qualquer outro valor de
 * `days` falha. Ausente = 7 dias (compatibilidade com a chamada
 * antiga sem input).
 */
export const adminDashboardSchema = z
  .object({
    days: z
      .union([z.literal(1), z.literal(7), z.literal(30)], {
        errorMap: () => ({ message: "Período deve ser 1, 7 ou 30 dias." }),
      })
      .default(7),
  })
  .strict();
export type AdminDashboardInput = z.output<typeof adminDashboardSchema>;

// ---------------------------------------------------------------------------
// Fase 24 (0037): paginação administrativa no servidor, pausa da loja
// completa e histórico de importação CSV.
// ---------------------------------------------------------------------------
const pageFields = {
  page: z.number().int().min(1).max(100000).default(1),
  pageSize: z.number().int().min(1).max(100).default(50),
  q: z.string().trim().max(120).default(""),
  /** Exportação do conjunto filtrado inteiro (teto no servidor). */
  exportAll: z.boolean().default(false),
};
const stockStateField = z.enum(["available", "out_of_stock", "unknown"]).nullable().optional();

export const adminProductsPageSchema = z
  .object({
    ...pageFields,
    categorySlug: z
      .string()
      .regex(/^[a-z0-9-]{1,40}$/)
      .nullable()
      .optional(),
    status: z.enum(["active", "inactive", "archived"]).nullable().optional(),
    stockState: stockStateField,
    sort: z
      .enum([
        "name",
        "name_desc",
        "price_asc",
        "price_desc",
        "stock_asc",
        "stock_desc",
        "updated_desc",
        "created_desc",
      ])
      .default("name"),
  })
  .strip();
export type AdminProductsPageInput = z.output<typeof adminProductsPageSchema>;

export const adminVariantsPageSchema = z
  .object({
    ...pageFields,
    productId: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,80}$/)
      .nullable()
      .optional(),
    status: z.enum(["active", "inactive", "archived"]).nullable().optional(),
    stockState: stockStateField,
    sort: z
      .enum(["name", "price_asc", "price_desc", "stock_asc", "stock_desc", "updated_desc"])
      .default("name"),
  })
  .strip();
export type AdminVariantsPageInput = z.output<typeof adminVariantsPageSchema>;

export const adminOrdersPageSchema = z
  .object({
    ...pageFields,
    status: z.enum(ORDER_STATUSES).or(z.literal("")).nullable().optional(),
    from: date.or(z.literal("")).nullable().optional(),
    to: date.or(z.literal("")).nullable().optional(),
    sort: z
      .enum(["created_desc", "created_asc", "total_asc", "total_desc", "delivery_asc"])
      .default("created_desc"),
  })
  .strip();
export type AdminOrdersPageInput = z.output<typeof adminOrdersPageSchema>;

export const storeOperationStateSchema = z
  .object({
    storeId: z.string().uuid("Loja inválida."),
    state: z.enum(["open", "restricted", "temporarily_closed", "maintenance"]),
    reason: z.string().trim().max(300, "Motivo muito longo.").nullable().optional(),
    publicMessage: z.string().trim().max(300, "Mensagem muito longa.").nullable().optional(),
    expectedReturnAt: z
      .string()
      .datetime({ offset: true, message: "Previsão de retorno inválida." })
      .nullable()
      .optional(),
    autoReopenAt: z
      .string()
      .datetime({ offset: true, message: "Reabertura automática inválida." })
      .nullable()
      .optional(),
    responsibleId: z.string().uuid("Responsável inválido.").nullable().optional(),
    responsibleName: z.string().trim().max(120, "Responsável muito longo.").nullable().optional(),
  })
  .strip()
  .superRefine((v, ctx) => {
    if (v.state !== "open" && !v.reason)
      ctx.addIssue({ code: "custom", message: "Informe o motivo." });
    if ((v.state === "temporarily_closed" || v.state === "maintenance") && !v.publicMessage)
      ctx.addIssue({
        code: "custom",
        message: "Informe a mensagem ao cliente.",
      });
    if (v.autoReopenAt && Date.parse(v.autoReopenAt) <= Date.now())
      ctx.addIssue({
        code: "custom",
        message: "Reabertura automática precisa ser no futuro.",
      });
  });
export type StoreOperationStateInput = z.output<typeof storeOperationStateSchema>;

export const storeOperationHistorySchema = z
  .object({
    storeId: z.string().uuid("Loja inválida."),
    page: z.number().int().min(1).max(100000).default(1),
    pageSize: z.number().int().min(1).max(100).default(20),
  })
  .strip();

export const importHistorySchema = z
  .object({
    page: z.number().int().min(1).max(100000).default(1),
    pageSize: z.number().int().min(1).max(100).default(20),
  })
  .strip();

/** Mostra só a primeira mensagem de validação, em português, sem detalhes internos. */
export function parseOrThrow<T extends z.ZodTypeAny>(schema: T, data: unknown): z.output<T> {
  const r = schema.safeParse(data);
  if (!r.success) throw new Error(r.error.issues[0]?.message ?? "Dados inválidos.");
  return r.data;
}
