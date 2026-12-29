import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { AlertTriangle, Info, RefreshCw } from "lucide-react";
import { AdminCard, AdminEmpty, AdminError, AdminLoading } from "@/components/admin/admin-ui";
import { formatBRL } from "@/data/products";
import { getAssistantAdminInsights } from "@/lib/assistant.functions";
import type { AssistantAdminInsightItem, AssistantAdminInsights } from "@/lib/assistant-core";

/**
 * Fase 34 — Relatórios: sinais do assistente para a operação.
 *
 * Somente leitura: chama `getAssistantAdminInsights` e mostra estoque
 * baixo/esgotado, promoções cadastradas, produtos com vendas
 * registradas e sugestões como hipóteses ("avalie…"), com o
 * disclaimer do núcleo. Nada aqui altera preço, estoque ou promoção —
 * qualquer ajuste continua nos módulos Produtos/Estoque/Promoções,
 * com as permissões deles. Sem dado de vendas, "populares" fica vazio
 * em vez de inventar número.
 */

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const itemList = (value: unknown): AssistantAdminInsightItem[] =>
  Array.isArray(value)
    ? (value.filter(
        (item) =>
          item !== null &&
          typeof item === "object" &&
          typeof (item as AssistantAdminInsightItem).productId === "string" &&
          typeof (item as AssistantAdminInsightItem).name === "string",
      ) as AssistantAdminInsightItem[])
    : [];

/** Aceita os insights diretos ou embrulhados em `{ insights }`. */
export function normalizeAssistantInsights(value: unknown): AssistantAdminInsights | null {
  const root = asRecord(value);
  const inner = asRecord(root?.["insights"]) ?? root;
  if (!inner) return null;
  return {
    lowStock: itemList(inner["lowStock"]),
    outOfStock: itemList(inner["outOfStock"]),
    promo: itemList(inner["promo"]),
    popular: itemList(inner["popular"]),
    suggestions: Array.isArray(inner["suggestions"])
      ? inner["suggestions"].filter((s): s is string => typeof s === "string")
      : [],
    disclaimer:
      typeof inner["disclaimer"] === "string" && inner["disclaimer"]
        ? inner["disclaimer"]
        : "Sinais determinísticos do cadastro e dos agregados informados; são hipóteses para avaliação, não certezas de demanda ou resultado.",
  };
}

const cents = (value: number) => formatBRL(value / 100);

function InsightRows({
  items,
  emptyTitle,
  emptyDescription,
}: {
  items: AssistantAdminInsightItem[];
  emptyTitle: string;
  emptyDescription: string;
}) {
  if (items.length === 0) return <AdminEmpty title={emptyTitle} description={emptyDescription} />;
  return (
    <ul className="divide-y divide-border">
      {items.map((item) => (
        <li
          key={item.productId}
          className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 py-2.5 text-sm"
        >
          <div className="min-w-0">
            <p className="font-medium">
              {item.name}
              {item.promotional && (
                <span className="ml-2 rounded-full bg-primary/10 px-2 py-0.5 text-xs font-semibold text-primary">
                  Promoção
                </span>
              )}
            </p>
            <p className="text-xs text-muted-foreground">
              {[item.brand, item.category].filter(Boolean).join(" · ")}
              {item.reason ? ` — ${item.reason}` : ""}
            </p>
          </div>
          <div className="shrink-0 text-right text-xs text-muted-foreground">
            <p className="text-sm font-semibold text-foreground">{cents(item.priceCents)}</p>
            <p>
              {item.stock === null ? "estoque não controlado" : `estoque: ${item.stock}`}
              {item.popularity !== null && item.popularity !== undefined
                ? ` · vendas/popularidade: ${item.popularity}`
                : ""}
            </p>
          </div>
        </li>
      ))}
    </ul>
  );
}

export function AssistantInsightsPanel() {
  const insightsFn = useServerFn(getAssistantAdminInsights) as (args: {
    data: Record<string, never>;
  }) => Promise<unknown>;
  const query = useQuery({
    queryKey: ["admin", "assistant-insights"],
    queryFn: async () => normalizeAssistantInsights(await insightsFn({ data: {} })),
    retry: false,
  });

  const refresh = (
    <button
      type="button"
      className="inline-flex min-h-9 items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
      disabled={query.isFetching}
      onClick={() => void query.refetch()}
    >
      <RefreshCw className="size-4" aria-hidden />
      {query.isFetching ? "Atualizando…" : "Atualizar"}
    </button>
  );

  if (query.isLoading)
    return (
      <AdminCard title="Relatórios do assistente" actions={refresh}>
        <AdminLoading label="Carregando sinais do catálogo…" />
      </AdminCard>
    );

  if (query.isError || !query.data)
    return (
      <AdminCard title="Relatórios do assistente" actions={refresh}>
        <AdminError
          title="Não foi possível carregar os sinais agora"
          message="O serviço de insights do assistente não respondeu. Nenhum preço ou estoque foi alterado; tente atualizar em instantes."
          onRetry={() => void query.refetch()}
        />
      </AdminCard>
    );

  const insights = query.data;

  return (
    <div className="space-y-4">
      <AdminCard
        title="Relatórios do assistente"
        description="Sinais determinísticos do cadastro e das vendas registradas para apoiar a operação. Somente leitura: este painel não altera preço, estoque nem promoção."
        actions={refresh}
      >
        <div role="note" className="flex gap-3 rounded-lg border border-border p-3 text-sm">
          <Info className="mt-0.5 size-5 shrink-0 text-primary" aria-hidden />
          <p>
            {insights.disclaimer} Para agir sobre um item, use os módulos Produtos, Estoque ou
            Promoções.
          </p>
        </div>

        {insights.suggestions.length > 0 && (
          <div className="mt-4 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-sm">
            <h3 className="flex items-center gap-2 font-semibold">
              <AlertTriangle className="size-4" aria-hidden /> Sugestões para avaliar
            </h3>
            <ul className="mt-1 list-disc space-y-1 pl-5">
              {insights.suggestions.map((suggestion) => (
                <li key={suggestion}>{suggestion}</li>
              ))}
            </ul>
          </div>
        )}
      </AdminCard>

      <div className="grid gap-4 xl:grid-cols-2">
        <AdminCard
          title="Estoque baixo"
          description="Produtos ativos com estoque cadastrado baixo (acima de zero)."
        >
          <InsightRows
            items={insights.lowStock}
            emptyTitle="Nenhum produto com estoque baixo"
            emptyDescription="Nenhum produto ativo está no limite de estoque baixo cadastrado."
          />
        </AdminCard>

        <AdminCard title="Esgotados" description="Produtos ativos com estoque cadastrado zerado.">
          <InsightRows
            items={insights.outOfStock}
            emptyTitle="Nenhum produto esgotado"
            emptyDescription="Nenhum produto ativo está com estoque cadastrado zerado."
          />
        </AdminCard>

        <AdminCard
          title="Promoções cadastradas"
          description="Preço atual abaixo do preço anterior cadastrado."
        >
          <InsightRows
            items={insights.promo}
            emptyTitle="Nenhuma promoção cadastrada"
            emptyDescription="Nenhum produto ativo tem preço anterior maior que o atual."
          />
        </AdminCard>

        <AdminCard
          title="Populares nas vendas registradas"
          description="Somente a partir de vendas/popularidade realmente registradas."
        >
          <InsightRows
            items={insights.popular}
            emptyTitle="Sem dados de vendas registrados"
            emptyDescription="Sem agregado de vendas/popularidade, não apontamos produtos populares para não inventar números."
          />
        </AdminCard>
      </div>
    </div>
  );
}
