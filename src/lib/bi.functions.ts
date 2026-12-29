import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { Json } from "@/integrations/supabase/types";
import { parseOrThrow } from "@/lib/admin-schemas";
import { normalizeBiReport, type BiReport } from "@/lib/bi-core";
import {
  BI_MIGRATION_MESSAGE,
  BI_VIEW_PERMISSION,
  biReportFiltersSchema,
  isMissingBiMigrationError,
} from "@/lib/bi-schemas";
import { assertPermission } from "@/lib/rbac-server";

export type { BiReport } from "@/lib/bi-core";
export type { BiReportFilters, BiReportFiltersInput } from "@/lib/bi-schemas";

/**
 * Fase 36 — BI/relatórios (server function).
 *
 * Padrão do repo (assistant/crm.functions): `requireSupabaseAuth` +
 * autorização no servidor, sem service role, rodando sob RLS como o
 * usuário. Autorização: admin legado (`has_role(admin)`, como
 * admin.functions) OU RBAC `reports.view` (`assertPermission`) — o
 * fallback do admin existe porque `reports` ainda não está na matriz
 * de `rbac-core.ts`; quando entrar, os dois caminhos continuam válidos
 * e a RPC deve repetir a checagem no banco (defesa em profundidade).
 *
 * Contrato da RPC (migration 0027 da Fase 36):
 * `bi_report(_from timestamptz, _to timestamptz, _filters jsonb)`
 * com período semiaberto `[_from, _to)` — aqui `from` vira
 * `fromT00:00:00-03:00` e `to` vira a meia-noite do dia seguinte
 * (America/Sao_Paulo, sem horário de verão). `_filters` leva
 * department/category/product_id/status (singular)/channel
 * (só delivery|pickup)/region/limit/timezone. O jsonb volta com
 * meta/definitions/summary/comparison.previous/breakdowns/time/
 * financial/stock/operations/customers em centavos inteiros e só
 * agregados (sem PII); `normalizeBiReport` traduz para `BiReport`.
 * `comparePrevious=false` não desliga o anterior na RPC (ela sempre
 * calcula); a UI só esconde a comparação.
 *
 * Sem a migration, falha honesta com `BI_MIGRATION_MESSAGE` — nenhum
 * número é calculado no cliente nem simulado.
 */

interface DbError {
  code?: string;
  message?: string;
}
interface LooseResult {
  data: unknown;
  error: DbError | null;
}
interface LooseDb {
  rpc(fn: string, args?: Record<string, Json>): PromiseLike<LooseResult>;
}
const loose = (db: unknown): LooseDb => db as LooseDb;

/** Admin legado OU `reports.view`; qualquer outro é recusado. */
async function assertBiAccess(db: unknown, userId: string): Promise<void> {
  const admin = await loose(db).rpc("has_role", { _user_id: userId, _role: "admin" });
  if (!admin.error && admin.data === true) return;
  // Sem papel admin: vale o RBAC. `assertPermission` lança a mensagem
  // de permissão padrão do repo quando o cargo não tem reports.view.
  await assertPermission(db, userId, BI_VIEW_PERMISSION);
}

export const getBiReport = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(biReportFiltersSchema, data ?? {}))
  .handler(async ({ context, data }): Promise<BiReport> => {
    await assertBiAccess(context.supabase, context.userId);

    if (data.statuses && data.statuses.length > 1)
      throw new Error("Filtre por um status de cada vez (a RPC de BI aceita um status).");
    if (data.channel && data.channel !== "delivery" && data.channel !== "pickup")
      throw new Error(
        "Canal ainda sem fonte no banco: o BI filtra só entrega (delivery) ou retirada (pickup).",
      );
    const nextDay = new Date(`${data.to}T00:00:00Z`);
    nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    const res = await loose(context.supabase).rpc("bi_report", {
      _from: `${data.from}T00:00:00-03:00`,
      _to: `${nextDay.toISOString().slice(0, 10)}T00:00:00-03:00`,
      _filters: {
        department: data.departmentSlug ?? null,
        category: data.categorySlug ?? null,
        product_id: data.productId ?? null,
        status: data.statuses?.[0] ?? null,
        channel: data.channel ?? null,
        region: data.region ?? null,
        limit: data.limit,
        timezone: data.timezone,
      },
    });
    if (res.error) {
      // Só código+mensagem do banco no log (sem filtro/dado de cliente).
      console.error("[bi] bi_report", res.error.code ?? "", res.error.message ?? "");
      if (isMissingBiMigrationError(res.error)) throw new Error(BI_MIGRATION_MESSAGE);
      if ((res.error.message ?? "").includes("bi_forbidden"))
        throw new Error("Você não tem permissão para ver relatórios.");
      if ((res.error.message ?? "").includes("bi_invalid_filter"))
        throw new Error("Filtro inválido para o relatório (confira período, região e status).");
      throw new Error("Não foi possível gerar o relatório. Tente de novo em instantes.");
    }
    if (res.data == null) throw new Error(BI_MIGRATION_MESSAGE);
    return normalizeBiReport(res.data, {
      from: data.from,
      to: data.to,
      timezone: data.timezone,
    });
  });
