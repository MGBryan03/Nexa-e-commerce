import { redactForLog } from "@/lib/security-core";
import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { Json } from "@/integrations/supabase/types";
import { parseOrThrow } from "@/lib/admin-schemas";
import { normalizeBiReport, redactBiReportCosts, type BiReport } from "@/lib/bi-core";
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
 * usuário. Autorização: `reports.view` via assertPermission (admin
 * legado/proprietário têm todas). Custo/margem exigem também
 * `costs.view`: sem ela, RPC (0033) e este servidor redigem os campos.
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

async function assertBiAccess(db: unknown, userId: string): Promise<boolean> {
  await assertPermission(db, userId, BI_VIEW_PERMISSION);
  try {
    await assertPermission(db, userId, "costs.view");
    return true;
  } catch {
    return false;
  }
}

export const getBiReport = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => parseOrThrow(biReportFiltersSchema, data ?? {}))
  .handler(async ({ context, data }): Promise<BiReport> => {
    const costsVisible = await assertBiAccess(context.supabase, context.userId);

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
      console.error("[bi] bi_report", res.error.code ?? "", redactForLog(res.error.message ?? ""));
      if (isMissingBiMigrationError(res.error)) throw new Error(BI_MIGRATION_MESSAGE);
      if ((res.error.message ?? "").includes("bi_forbidden"))
        throw new Error("Você não tem permissão para ver relatórios.");
      if ((res.error.message ?? "").includes("bi_invalid_filter"))
        throw new Error("Filtro inválido para o relatório (confira período, região e status).");
      throw new Error("Não foi possível gerar o relatório. Tente de novo em instantes.");
    }
    if (res.data == null) throw new Error(BI_MIGRATION_MESSAGE);
    const report = normalizeBiReport(res.data, {
      from: data.from,
      to: data.to,
      timezone: data.timezone,
    });
    return costsVisible ? report : redactBiReportCosts(report);
  });

/**
 * Fase 29 — demanda de busca (0037): termos mais buscados, pesquisas
 * sem resultado, pesquisas só com item indisponível e produtos
 * esgotados que casam com termos do período. Fonte:
 * search_demand_daily (buscas executadas página 1 sem outros
 * filtros, agregado sem PII). Legado search_terms vai separado,
 * sem período/resultado. Sem a migration, erro honesto.
 */
export type BiSearchDemand = {
  from: string;
  to: string;
  data_since: string | null;
  totals: {
    searches: number;
    zero_result_searches: number;
    unavailable_searches: number;
    result_known_searches: number;
  };
  top_terms: { [key: string]: Json }[];
  zero_result_terms: { [key: string]: Json }[];
  unavailable_terms: { [key: string]: Json }[];
  unavailable_products: { [key: string]: Json }[];
  legacy_popular_terms: { [key: string]: Json }[];
  source_note: string;
};

export const getBiSearchDemand = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data?: { from?: string; to?: string; limit?: number }) => {
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    const from = data?.from;
    const to = data?.to;
    if ((from && !dateRe.test(from)) || (to && !dateRe.test(to)))
      throw new Error("Período inválido.");
    return {
      from: from ?? null,
      to: to ?? null,
      limit: Math.min(Math.max(Math.floor(data?.limit ?? 20), 1), 100),
    };
  })
  .handler(async ({ context, data }): Promise<BiSearchDemand> => {
    await assertPermission(context.supabase, context.userId, BI_VIEW_PERMISSION);
    const res = await loose(context.supabase).rpc("bi_search_demand", {
      _from: data.from,
      _to: data.to,
      _limit: data.limit,
    } as Record<string, Json>);
    if (res.error) {
      console.error(
        "[bi] bi_search_demand",
        res.error.code ?? "",
        redactForLog(res.error.message ?? ""),
      );
      if ((res.error.message ?? "").includes("forbidden"))
        throw new Error("Você não tem permissão para ver relatórios.");
      throw new Error(
        "Demanda de busca requer a migration 0037, ainda não aplicada neste ambiente.",
      );
    }
    return res.data as BiSearchDemand;
  });
