import { z } from "zod";
import { ORDER_STATUSES } from "@/lib/admin";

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
    slug: z.string().regex(/^[a-z0-9-]{1,120}$/, "URL inválida.").nullable().optional(),
    sku: z.string().trim().min(1).max(80).nullable().optional(),
    ean: z.string().regex(/^(?:\d{8}|\d{12}|\d{13}|\d{14})$/, "EAN/GTIN deve ter 8, 12, 13 ou 14 dígitos.").nullable().optional(),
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
    images: z.array(z.string().max(1000).regex(/^https:\/\//, "Use fotos https.")).max(5, "Máximo de 5 fotos.").optional(),
    related_ids: z.array(z.string().max(80)).max(20).optional(),
    status: z.enum(["active", "inactive", "archived"]).optional(),
  })
  .strip()
  .refine((p) => p.old_price == null || p.old_price > p.price, {
    message: "O preço 'de' deve ser maior que o preço atual.",
  });

export const saveProductSchema = z.object({ product: productInputSchema, isNew: z.boolean() });

export const saveCategorySchema = z
  .object({
    slug: z
      .string()
      .trim()
      .regex(/^[a-z0-9-]{1,40}$/, "Informe o código (letras minúsculas, números e hífen)."),
    name: z.string().trim().min(1, "Informe o nome.").max(60),
    emoji: z.string().trim().min(1).max(16).default("🛒"),
    sort_order: z.number().int().min(0).max(1000),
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

/** Mostra só a primeira mensagem de validação, em português, sem detalhes internos. */
export function parseOrThrow<T extends z.ZodTypeAny>(schema: T, data: unknown): z.output<T> {
  const r = schema.safeParse(data);
  if (!r.success) throw new Error(r.error.issues[0]?.message ?? "Dados inválidos.");
  return r.data;
}
