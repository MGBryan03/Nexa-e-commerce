import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { formatBrlCents, formatPercent, type BiReport } from "@/lib/bi-core";
import { getBiSearchDemand } from "@/lib/bi.functions";
import {
  buildAbcCurve,
  buildProfitability,
  buildReplenishment,
  type BiProductEconomics,
} from "@/lib/fase26-29-core";
import { getBiCommercialExtras } from "@/lib/fase26-29.functions";

/**
 * Fase 29 — inteligência comercial sobre o relatório real (bi_report)
 * + demanda de busca da 0037 + extras de operação. Só dado registrado:
 * margem sem custo é desconhecida, canal físico sem integração é
 * indisponível e nenhuma correlação é apresentada como causa.
 */

const card = "rounded-xl border border-border bg-card p-4";

function Table({ headers, rows, empty }: { headers: string[]; rows: string[][]; empty: string }) {
  if (!rows.length) return <p className="py-3 text-sm text-muted-foreground">{empty}</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-72 text-sm">
        <thead className="bg-muted text-left">
          <tr>
            {headers.map((h) => (
              <th key={h} scope="col" className="p-2">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i} className="border-t border-border">
              {row.map((cell, j) => (
                <td key={j} className="p-2">
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const termRows = (rows: { [key: string]: unknown }[] | undefined, field: string) =>
  (rows ?? []).map((r) => [
    String(r["term"] ?? r["name"] ?? "—"),
    String(r[field] ?? r["searches"] ?? 0),
  ]);

export function BiCommercialPanel({
  report,
  from,
  to,
}: {
  report: BiReport;
  from: string;
  to: string;
}) {
  const demandFn = useServerFn(getBiSearchDemand);
  const demand = useQuery({
    queryKey: ["admin", "bi", "search-demand", from, to],
    queryFn: () => demandFn({ data: { from, to, limit: 20 } }),
    retry: false,
  });
  const extrasFn = useServerFn(getBiCommercialExtras);
  const extras = useQuery({
    queryKey: ["admin", "bi", "commercial-extras", from, to],
    queryFn: () => extrasFn({ data: { from, to } }),
    retry: false,
  });

  const periodDays = Math.max(
    1,
    Math.round(
      (new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime()) / 86400000,
    ) + 1,
  );

  const economics = useMemo<BiProductEconomics[]>(() => {
    const sold: BiProductEconomics[] = report.byProduct.map((p) => ({
      productId: p.productId ?? p.key,
      label: p.label,
      quantity: p.quantity,
      netRevenueCents: p.netRevenueCents,
      costCents: p.costCents,
      marginPercent: p.marginPercent,
      stock: p.stock,
      minStock: null,
      daysWithoutSale: null,
    }));
    const soldIds = new Set(sold.map((p) => p.productId));
    const dead = report.stock.deadStockItems
      .filter((p) => !p.productId || !soldIds.has(p.productId))
      .map((p) => ({
        productId: p.productId ?? p.label,
        label: p.label,
        quantity: p.soldQuantity,
        netRevenueCents: 0,
        costCents: null,
        marginPercent: null,
        stock: p.stock,
        minStock: p.minStock,
        daysWithoutSale: p.daysWithoutSale,
      }));
    const low = report.stock.lowStockItems.map((p) => ({
      productId: p.productId ?? p.label,
      label: p.label,
      quantity: p.soldQuantity,
      netRevenueCents: 0,
      costCents: p.costValueCents,
      marginPercent: null,
      stock: p.stock,
      minStock: p.minStock,
      daysWithoutSale: p.daysWithoutSale,
    }));
    // Reposição precisa do mínimo: funde lowStock sobre o vendido.
    const byId = new Map(sold.map((p) => [p.productId, p]));
    for (const item of low) {
      const current = byId.get(item.productId);
      if (current) {
        current.minStock = item.minStock;
        if (current.stock == null) current.stock = item.stock;
      } else byId.set(item.productId, item);
    }
    return [...byId.values(), ...dead.filter((d) => !byId.has(d.productId))];
  }, [report]);

  const profitability = buildProfitability(economics);
  const abc = buildAbcCurve(economics);
  const replenishment = buildReplenishment(economics, periodDays, 7);
  const topHours = [...report.byHour]
    .filter((h) => h.orders > 0)
    .sort((a, b) => b.orders - a.orders)
    .slice(0, 6);
  const e = extras.data;
  const d = demand.data;

  return (
    <section className="space-y-4" aria-label="Inteligência comercial">
      <div className={card}>
        <h2 className="font-semibold">Inteligência comercial</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          O que comprar, o que promover e onde melhorar o atendimento — só com registros reais do
          período. Margem usa o custo atual cadastrado (não é lucro líquido); produto sem custo fica
          fora do ranking de margem ({profitability.withoutCostCount} vendido(s) sem custo).
        </p>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <div className={card}>
          <h3 className="mb-2 font-semibold">Produtos mais rentáveis (lucro bruto)</h3>
          <Table
            headers={["Produto", "Lucro bruto", "Margem", "Qtd."]}
            rows={profitability.mostProfitable.map((p) => [
              p.label,
              formatBrlCents(p.grossProfitCents),
              formatPercent(p.marginPercent),
              String(p.quantity),
            ])}
            empty="Sem produto vendido com custo cadastrado no período — margem desconhecida, não zero."
          />
        </div>
        <div className={card}>
          <h3 className="mb-2 font-semibold">Menor margem</h3>
          <Table
            headers={["Produto", "Margem", "Receita líquida", "Qtd."]}
            rows={profitability.lowestMargin.map((p) => [
              p.label,
              formatPercent(p.marginPercent),
              formatBrlCents(p.netRevenueCents),
              String(p.quantity),
            ])}
            empty="Sem margem calculável no período (custo não cadastrado)."
          />
        </div>
        <div className={card}>
          <h3 className="mb-2 font-semibold">Produtos parados (com estoque, sem venda)</h3>
          <Table
            headers={["Produto", "Estoque", "Dias sem venda"]}
            rows={profitability.stalled.map((p) => [
              p.label,
              p.stock == null ? "desconhecido" : String(p.stock),
              p.daysWithoutSale == null ? "sem registro" : String(p.daysWithoutSale),
            ])}
            empty="Nenhum produto parado com estoque conhecido no recorte."
          />
        </div>
        <div className={card}>
          <h3 className="mb-2 font-semibold">Curva ABC (receita líquida)</h3>
          <Table
            headers={["Classe", "Produto", "Participação", "Acumulado"]}
            rows={abc
              .slice(0, 20)
              .map((p) => [
                p.abc,
                p.label,
                formatPercent(p.sharePercent),
                formatPercent(p.cumulativePercent),
              ])}
            empty="Sem venda no período para montar a curva ABC."
          />
          <p className="mt-1 text-xs text-muted-foreground">
            A até 80% da receita, B até 95%, C o restante.
          </p>
        </div>
      </div>

      <div className={card}>
        <h3 className="mb-2 font-semibold">Demanda de busca</h3>
        {demand.isLoading ? (
          <p className="text-sm text-muted-foreground">Carregando demanda de busca...</p>
        ) : demand.isError || !d ? (
          <p className="text-sm text-muted-foreground">
            Demanda de busca requer a migration 0037, ainda não aplicada neste ambiente. Nenhum
            termo é estimado.
          </p>
        ) : (
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">
              {d.totals.searches} busca(s) registrada(s) no período
              {d.data_since ? ` (coleta desde ${d.data_since})` : ""} ·{" "}
              {d.totals.zero_result_searches} sem resultado · {d.totals.unavailable_searches} só com
              item indisponível. {d.source_note}
            </p>
            <div className="grid gap-4 lg:grid-cols-3">
              <div>
                <h4 className="mb-1 text-sm font-semibold">Mais pesquisados</h4>
                <Table
                  headers={["Termo", "Buscas"]}
                  rows={termRows(d.top_terms, "searches")}
                  empty="Sem busca registrada no período."
                />
              </div>
              <div>
                <h4 className="mb-1 text-sm font-semibold">Pesquisas sem resultado</h4>
                <Table
                  headers={["Termo", "Buscas sem resultado"]}
                  rows={termRows(d.zero_result_terms, "zero_result_searches")}
                  empty="Nenhuma pesquisa sem resultado — ou coleta ainda sem base."
                />
              </div>
              <div>
                <h4 className="mb-1 text-sm font-semibold">Pesquisados e indisponíveis</h4>
                <Table
                  headers={["Termo/produto", "Buscas"]}
                  rows={[
                    ...termRows(d.unavailable_terms, "unavailable_searches"),
                    ...termRows(d.unavailable_products, "searches"),
                  ]}
                  empty="Nenhum item indisponível pesquisado no período."
                />
              </div>
            </div>
            {d.legacy_popular_terms.length > 0 && (
              <p className="text-xs text-muted-foreground">
                Termos populares antigos (acumulado sem período/resultado, fora das contas acima):{" "}
                {d.legacy_popular_terms.map((t) => String(t["term"])).join(", ")}.
              </p>
            )}
          </div>
        )}
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <div className={card}>
          <h3 className="mb-2 font-semibold">Horários de maior movimento</h3>
          <Table
            headers={["Hora", "Pedidos", "Receita líquida"]}
            rows={topHours.map((h) => [
              `${String(h.hour).padStart(2, "0")}h`,
              String(h.orders),
              formatBrlCents(h.netRevenueCents),
            ])}
            empty="Sem pedidos no período."
          />
        </div>
        <div className={card}>
          <h3 className="mb-2 font-semibold">Regiões/bairros com mais pedidos</h3>
          <Table
            headers={["Região (zona de entrega)", "Pedidos", "Receita líquida"]}
            rows={report.byRegion
              .slice(0, 10)
              .map((r) => [r.label, String(r.orders), formatBrlCents(r.netRevenueCents)])}
            empty="Sem região registrada nos pedidos do período."
          />
          <p className="mt-1 text-xs text-muted-foreground">
            Agrupado pela zona de entrega registrada no pedido; bairro livre do endereço não é
            inferido.
          </p>
        </div>
        <div className={card}>
          <h3 className="mb-2 font-semibold">Clientes que mais compram</h3>
          {extras.isLoading ? (
            <p className="text-sm text-muted-foreground">Carregando...</p>
          ) : (
            <Table
              headers={["Cliente", "Pedidos", "Total"]}
              rows={(e?.topCustomers ?? []).map((c) => [
                c.label,
                String(c.orders),
                formatBrlCents(c.totalCents),
              ])}
              empty="Sem compra confirmada no período."
            />
          )}
        </div>
        <div className={card}>
          <h3 className="mb-2 font-semibold">Recompra e abandono de checkout</h3>
          {extras.isLoading ? (
            <p className="text-sm text-muted-foreground">Carregando...</p>
          ) : extras.isError || !e ? (
            <p className="text-sm text-muted-foreground">
              Extras de comportamento indisponíveis agora.
            </p>
          ) : (
            <ul className="space-y-1 text-sm">
              <li>
                Taxa de recompra no período: <strong>{formatPercent(e.repeatRatePercent)}</strong>{" "}
                dos clientes compraram 2+ vezes (relatório geral:{" "}
                {formatPercent(report.customers.repeatRatePercent)}).
              </li>
              <li>
                Abandono de checkout:{" "}
                {e.abandonment == null ? (
                  "indisponível (sem registro de carrinho)"
                ) : e.abandonment.total === 0 ? (
                  "sem carrinho registrado no período"
                ) : (
                  <>
                    <strong>{formatPercent(e.abandonment.abandonmentPercent)}</strong> de{" "}
                    {e.abandonment.total} carrinho(s) · conversão{" "}
                    {formatPercent(e.abandonment.conversionPercent)}
                    {e.abandonedConsented != null
                      ? ` · ${e.abandonedConsented} ativo(s) com consentimento de recuperação`
                      : ""}
                  </>
                )}
              </li>
            </ul>
          )}
        </div>
        <div className={card}>
          <h3 className="mb-2 font-semibold">Operação: separação, entrega e cancelamentos</h3>
          {extras.isLoading ? (
            <p className="text-sm text-muted-foreground">Carregando...</p>
          ) : extras.isError || !e ? (
            <p className="text-sm text-muted-foreground">Tempos de operação indisponíveis agora.</p>
          ) : (
            <div className="space-y-3 text-sm">
              <ul className="space-y-1">
                <li>
                  Tempo médio de separação:{" "}
                  <strong>
                    {e.pickingMinutes.average == null
                      ? "sem base (carimbos de separação/conferência ausentes)"
                      : `${e.pickingMinutes.average.toLocaleString("pt-BR")} min (${e.pickingMinutes.samples} pedido(s))`}
                  </strong>
                </li>
                <li>
                  Tempo médio de entrega (saída → entregue):{" "}
                  <strong>
                    {e.deliveryMinutes.average == null
                      ? "sem base (carimbos de saída/entrega ausentes)"
                      : `${e.deliveryMinutes.average.toLocaleString("pt-BR")} min (${e.deliveryMinutes.samples} pedido(s))`}
                  </strong>
                </li>
                <li>
                  Cancelamentos no período: <strong>{e.cancelledOrders}</strong>
                </li>
              </ul>
              <Table
                headers={["Motivo do cancelamento", "Qtd.", "Participação"]}
                rows={e.cancellations.map((c) => [
                  c.reason,
                  String(c.count),
                  formatPercent(c.sharePercent),
                ])}
                empty="Nenhum cancelamento no período."
              />
            </div>
          )}
        </div>
        <div className={card}>
          <h3 className="mb-2 font-semibold">Sugestão de reposição (7 dias de cobertura)</h3>
          <Table
            headers={["Produto", "Estoque", "Venda/dia", "Cobertura", "Sugerido"]}
            rows={replenishment
              .slice(0, 20)
              .map((r) => [
                r.label,
                String(r.stock),
                r.avgDailySales.toLocaleString("pt-BR"),
                r.coverageDays == null
                  ? "sem venda"
                  : `${r.coverageDays.toLocaleString("pt-BR")} dia(s)`,
                String(r.suggestedQty),
              ])}
            empty="Nada a repor pelo critério (venda média real × cobertura, estoque conhecido)."
          />
          {replenishment[0] && (
            <p className="mt-1 text-xs text-muted-foreground">{replenishment[0].reason}</p>
          )}
        </div>
      </div>

      <div className={card}>
        <h3 className="mb-2 font-semibold">Vendas físicas × digitais</h3>
        <p className="text-sm text-muted-foreground">
          {e?.physicalChannel.note ??
            "Comparando canais somente com integração real; carregando estado da integração..."}
        </p>
        <p className="mt-1 text-sm">
          Digital (loja online) no período: {report.summary.orders} pedido(s) confirmado(s),{" "}
          {formatBrlCents(report.summary.netRevenueCents)} de receita líquida.
        </p>
      </div>
    </section>
  );
}
