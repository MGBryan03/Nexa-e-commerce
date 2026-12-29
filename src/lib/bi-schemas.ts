import { z } from "zod";
import { BI_TIMEZONE, biPeriodDays, isBiDate } from "@/lib/bi-core";

/**
 * Fase 36 — BI/relatórios: schemas de entrada (zod `.strict()`).
 *
 * Campo desconhecido é erro, nunca descartado em silêncio: num relatório
 * financeiro, filtro ignorado é número que o operador acha que filtrou
 * (e campo de permissão/loja vindo do cliente nunca é aceito — quem
 * autoriza é `requireSupabaseAuth` + admin/RBAC no servidor e a RPC).
 * Entradas em camelCase (contrato da UI); a server function traduz
 * para os args `_snake_case` da RPC `bi_report`.
 */

export const BI_VIEW_PERMISSION = "reports.view";
export const BI_EXPORT_PERMISSION = "reports.export";

export const BI_MIGRATION_MESSAGE =
  "O BI/relatórios requer a migration da Fase 36 (RPC bi_report), ainda não aplicada neste ambiente. Nenhum número foi inventado ou simulado.";

/** Erro de RPC/tabela/coluna ausente = migration da Fase 36 não aplicada. */
export function isMissingBiMigrationError(
  error: { code?: string; message?: string } | null | undefined,
): boolean {
  if (!error) return false;
  if (["42P01", "42703", "42883", "PGRST202", "PGRST204", "PGRST205"].includes(error.code ?? ""))
    return true;
  const message = (error.message ?? "").toLowerCase();
  return (
    message.includes("does not exist") ||
    message.includes("could not find") ||
    message.includes("schema cache")
  );
}

/**
 * Status aceitos no filtro: legados de `orders.status` (é o que a RPC
 * `bi_report` valida; status operacional da Fase 25 não entra aqui).
 * A RPC aceita UM status — a server function recusa mais de um.
 */
export const BI_ORDER_STATUSES = [
  "pending_confirmation",
  "confirmed",
  "preparing",
  "ready_for_delivery",
  "out_for_delivery",
  "delivered",
  "cancelled",
] as const;
export type BiOrderStatus = (typeof BI_ORDER_STATUSES)[number];

/**
 * Canais aceitos no schema. A RPC só filtra fulfillment
 * (`delivery`/`pickup`); os demais são recusados honestamente pela
 * server function até existir fonte de canal de venda no banco.
 */
export const BI_CHANNELS = ["delivery", "pickup"] as const;
export type BiChannel = (typeof BI_CHANNELS)[number];

export const BI_EXPORT_FORMATS = ["csv", "xls", "pdf"] as const;
export type BiExportFormat = (typeof BI_EXPORT_FORMATS)[number];

/** Janela máxima de um relatório (evita varredura sem fim na RPC). */
export const BI_MAX_PERIOD_DAYS = 366;

const biDate = z.string().trim().refine(isBiDate, "Data inválida (use AAAA-MM-DD).");

const slug = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9-]{0,79}$/, "Código inválido (use o slug).");

export const biReportFiltersSchema = z
  .object({
    /** Início inclusivo `YYYY-MM-DD` (horário da loja). */
    from: biDate,
    /** Fim inclusivo `YYYY-MM-DD`; não pode ser antes de `from`. */
    to: biDate,
    /** Departamento (slug de `categories`, convenção do repo). */
    departmentSlug: slug.nullable().optional(),
    categorySlug: slug.nullable().optional(),
    productId: z.string().trim().min(1).max(120).nullable().optional(),
    statuses: z
      .array(z.enum(BI_ORDER_STATUSES))
      .max(BI_ORDER_STATUSES.length)
      .transform((values) => [...new Set(values)])
      .optional(),
    channel: z.enum(BI_CHANNELS).nullable().optional(),
    /** Região agregada (zona de entrega/cidade/UF) — nunca endereço. */
    region: z.string().trim().min(1).max(80).nullable().optional(),
    /** Inclui o período anterior equivalente para comparação. */
    comparePrevious: z.boolean().default(true),
    /** Teto de linhas nos rankings (produtos/categorias/departamentos). */
    limit: z.number().int().min(1).max(100).default(20),
    timezone: z.literal(BI_TIMEZONE).default(BI_TIMEZONE),
  })
  .strict()
  .superRefine((value, ctx) => {
    const days = biPeriodDays(value.from, value.to);
    if (days == null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["to"],
        message: "Período inválido: a data final não pode ser antes da inicial.",
      });
    } else if (days > BI_MAX_PERIOD_DAYS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["to"],
        message: `Período máximo de ${BI_MAX_PERIOD_DAYS} dias por relatório.`,
      });
    }
  });
export type BiReportFilters = z.infer<typeof biReportFiltersSchema>;
export type BiReportFiltersInput = z.input<typeof biReportFiltersSchema>;

/**
 * Exportação é gerada no cliente a partir do relatório já autorizado
 * (`reports.view`); este schema só valida formato + os mesmos filtros,
 * sem aceitar permissão/loja/usuário vindos do cliente.
 */
export const biExportSchema = z
  .object({
    format: z.enum(BI_EXPORT_FORMATS),
    filters: biReportFiltersSchema,
  })
  .strict();
export type BiExportInput = z.infer<typeof biExportSchema>;
