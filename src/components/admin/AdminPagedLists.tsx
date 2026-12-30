import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import {
  listAdminOrdersPage,
  listAdminProductsPage,
  listAdminVariantsPage,
  type AdminPageResult,
  type AdminPageRow,
} from "@/lib/admin.functions";
import { rowsToCsv } from "@/lib/fase24-25-ui-core";

const input = "rounded-md border border-input bg-background px-3 py-2 text-sm";
const btn2 =
  "rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50";
const btn =
  "rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50";
const card = "rounded-xl border border-border bg-card p-4";

const rowText = (row: AdminPageRow, key: string) => {
  const v = row[key];
  return v == null || v === "" ? "—" : String(v);
};
const rowNumber = (row: AdminPageRow, key: string) => {
  const n = Number(row[key]);
  return Number.isFinite(n) ? n : null;
};
const rowBrl = (row: AdminPageRow, key: string) => {
  const n = rowNumber(row, key);
  return n == null ? "—" : n.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
};
const stockBreakdown = (row: AdminPageRow) =>
  row["stock_state"] === "unknown"
    ? "desconhecido"
    : `disp. ${rowText(row, "available_qty")} · fís. ${rowText(row, "physical_qty")} · res. ${rowText(row, "reserved_qty")} · bloq. ${rowText(row, "blocked_qty")} · mín. ${rowText(row, "availability_min_qty")}`;

function downloadCsv(name: string, rows: AdminPageRow[]) {
  const blob = new Blob([rowsToCsv(rows as Record<string, unknown>[])], {
    type: "text/csv;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

type Column = { label: string; render: (row: AdminPageRow) => ReactNode };

function PagedTable({
  title,
  queryKey,
  fetchPage,
  columns,
  filters,
  filterKey,
  selected,
  onSelectedChange,
  rowId,
  exportName,
  onRowAction,
}: {
  title: string;
  queryKey: string;
  fetchPage: (args: {
    page: number;
    pageSize: number;
    exportAll: boolean;
  }) => Promise<AdminPageResult>;
  columns: Column[];
  filters: ReactNode;
  filterKey: string;
  selected: string[];
  onSelectedChange: (ids: string[]) => void;
  rowId: (row: AdminPageRow) => string;
  exportName: string;
  onRowAction?: (row: AdminPageRow) => ReactNode;
}) {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [goPage, setGoPage] = useState("");
  const [exporting, setExporting] = useState(false);
  const [exportMsg, setExportMsg] = useState<string | null>(null);
  const [selectedRows, setSelectedRows] = useState<Map<string, AdminPageRow>>(new Map());
  const lastFilterKey = useRef(filterKey);
  useEffect(() => {
    if (lastFilterKey.current !== filterKey) {
      lastFilterKey.current = filterKey;
      setPage(1);
    }
  }, [filterKey]);
  const query = useQuery({
    queryKey: ["admin", "paged", queryKey, filterKey, page, pageSize],
    queryFn: () => fetchPage({ page, pageSize, exportAll: false }),
    placeholderData: keepPreviousData,
    retry: false,
  });
  const rows = query.data?.rows ?? [];
  const total = query.data?.total ?? 0;
  const totalPages = query.data?.totalPages ?? 1;
  const start = total === 0 ? 0 : (Math.min(page, totalPages) - 1) * pageSize + 1;
  const end = (Math.min(page, totalPages) - 1) * pageSize + rows.length;
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  useEffect(() => {
    if (query.data && page > totalPages) setPage(totalPages);
  }, [page, query.data, totalPages]);

  const toggle = (row: AdminPageRow, checked: boolean) => {
    const id = rowId(row);
    setSelectedRows((prev) => {
      const next = new Map(prev);
      if (checked) next.set(id, row);
      else next.delete(id);
      return next;
    });
    onSelectedChange(checked ? [...new Set([...selected, id])] : selected.filter((x) => x !== id));
  };
  const togglePage = (checked: boolean) => {
    const ids = rows.map(rowId);
    setSelectedRows((prev) => {
      const next = new Map(prev);
      for (const row of rows) {
        if (checked) next.set(rowId(row), row);
        else next.delete(rowId(row));
      }
      return next;
    });
    onSelectedChange(
      checked ? [...new Set([...selected, ...ids])] : selected.filter((id) => !ids.includes(id)),
    );
  };
  const exportFiltered = async () => {
    setExporting(true);
    setExportMsg(null);
    try {
      const result = await fetchPage({ page: 1, pageSize, exportAll: true });
      downloadCsv(exportName, result.rows);
      setExportMsg(
        result.truncated
          ? `Exportadas ${result.rows.length} de ${result.total} linhas filtradas (teto de exportação).`
          : `Exportadas ${result.rows.length} linha(s) do conjunto filtrado.`,
      );
    } catch (e) {
      setExportMsg(e instanceof Error ? e.message : "Não foi possível exportar.");
    } finally {
      setExporting(false);
    }
  };

  const exportSelected = async () => {
    setExporting(true);
    setExportMsg(null);
    try {
      const known = new Map(selectedRows);
      if (selected.some((id) => !known.has(id))) {
        const result = await fetchPage({ page: 1, pageSize, exportAll: true });
        for (const row of result.rows) if (selectedSet.has(rowId(row))) known.set(rowId(row), row);
      }
      const rowsOut = selected.map((id) => known.get(id)).filter(Boolean) as AdminPageRow[];
      if (rowsOut.length) downloadCsv(exportName.replace(".csv", "-selecionados.csv"), rowsOut);
      setExportMsg(
        rowsOut.length === selected.length
          ? `Exportados ${rowsOut.length} registro(s) selecionado(s).`
          : `Exportados ${rowsOut.length} de ${selected.length} selecionado(s); os demais estão fora do filtro atual ou do teto de exportação.`,
      );
    } catch (e) {
      setExportMsg(e instanceof Error ? e.message : "Não foi possível exportar os selecionados.");
    } finally {
      setExporting(false);
    }
  };

  return (
    <section className={`${card} space-y-3`} aria-label={title}>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-semibold">{title}</h2>
        <span className="text-sm text-muted-foreground">
          {query.isLoading ? "carregando…" : `${total} registro(s) no servidor`}
        </span>
        <span className="ml-auto flex flex-wrap gap-2">
          <button
            type="button"
            className={btn2}
            disabled={exporting}
            onClick={() => void exportFiltered()}
          >
            {exporting ? "Exportando…" : "Exportar filtrado"}
          </button>
          <button
            type="button"
            className={btn2}
            disabled={selected.length === 0 || exporting}
            onClick={() => void exportSelected()}
          >
            Exportar selecionados ({selected.length})
          </button>
          {selected.length > 0 && (
            <button
              type="button"
              className={btn2}
              onClick={() => {
                setSelectedRows(new Map());
                onSelectedChange([]);
              }}
            >
              Limpar seleção
            </button>
          )}
        </span>
      </div>
      <div className="flex flex-wrap items-end gap-2">{filters}</div>
      {exportMsg && (
        <p role="status" className="text-sm">
          {exportMsg}
        </p>
      )}
      {query.isError ? (
        <p role="alert" className="text-sm text-destructive">
          {query.error instanceof Error
            ? query.error.message
            : "Paginação administrativa requer a migration 0037 aplicada."}
        </p>
      ) : (
        <>
          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="w-full text-sm">
              <thead className="bg-muted text-left">
                <tr>
                  <th scope="col" className="p-2">
                    <input
                      type="checkbox"
                      aria-label={`Selecionar página de ${title}`}
                      checked={rows.length > 0 && rows.every((r) => selectedSet.has(rowId(r)))}
                      onChange={(e) => togglePage(e.target.checked)}
                    />
                  </th>
                  {columns.map((c) => (
                    <th key={c.label} scope="col" className="p-2">
                      {c.label}
                    </th>
                  ))}
                  {onRowAction && <th scope="col" className="p-2" />}
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={rowId(row)} className="border-t border-border">
                    <td className="p-2">
                      <input
                        type="checkbox"
                        aria-label={`Selecionar ${rowText(row, "name") === "—" ? rowId(row) : rowText(row, "name")}`}
                        checked={selectedSet.has(rowId(row))}
                        onChange={(e) => toggle(row, e.target.checked)}
                      />
                    </td>
                    {columns.map((c) => (
                      <td key={c.label} className="p-2">
                        {c.render(row)}
                      </td>
                    ))}
                    {onRowAction && <td className="p-2">{onRowAction(row)}</td>}
                  </tr>
                ))}
                {!query.isLoading && rows.length === 0 && (
                  <tr>
                    <td className="p-3 text-muted-foreground" colSpan={columns.length + 2}>
                      Nenhum registro com estes filtros.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <button
              type="button"
              className={btn2}
              disabled={page <= 1 || query.isFetching}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              Anterior
            </button>
            <span aria-current="page">
              Página {Math.min(page, totalPages)} de {totalPages} · mostrando {start}–{end} de{" "}
              {total}
            </span>
            <button
              type="button"
              className={btn2}
              disabled={page >= totalPages || query.isFetching}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            >
              Próxima
            </button>
            <form
              className="flex items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                const n = Number(goPage);
                if (Number.isFinite(n)) setPage(Math.min(totalPages, Math.max(1, Math.floor(n))));
                setGoPage("");
              }}
            >
              <label>
                Ir para{" "}
                <input
                  className={`${input} w-16`}
                  inputMode="numeric"
                  value={goPage}
                  onChange={(e) => setGoPage(e.target.value)}
                  aria-label={`Ir para a página de ${title}`}
                />
              </label>
              <button type="submit" className={btn2}>
                Ir
              </button>
            </form>
            <label>
              Por página{" "}
              <select
                className={input}
                value={pageSize}
                onChange={(e) => {
                  setPageSize(Number(e.target.value));
                  setPage(1);
                }}
                aria-label={`Registros por página de ${title}`}
              >
                {[10, 25, 50, 100].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
            {selected.length > 0 && (
              <span className="font-medium">{selected.length} selecionado(s) entre páginas</span>
            )}
          </div>
        </>
      )}
    </section>
  );
}

export function AdminProductsPaged({
  categories,
  selected,
  onSelectedChange,
  onEdit,
}: {
  categories: { slug: string; name: string }[];
  selected: string[];
  onSelectedChange: (ids: string[]) => void;
  onEdit: (row: AdminPageRow) => void;
}) {
  const fetchFn = useServerFn(listAdminProductsPage);
  const [q, setQ] = useState("");
  const [categorySlug, setCategorySlug] = useState("");
  const [status, setStatus] = useState("");
  const [stockState, setStockState] = useState("");
  const [sort, setSort] = useState("name");
  const filterKey = JSON.stringify({ q, categorySlug, status, stockState, sort });
  return (
    <PagedTable
      title="Produtos (paginação no servidor)"
      queryKey="products"
      filterKey={filterKey}
      selected={selected}
      onSelectedChange={onSelectedChange}
      rowId={(r) => String(r["id"])}
      exportName="mercado-matos-produtos-filtrados.csv"
      fetchPage={({ page, pageSize, exportAll }) =>
        fetchFn({
          data: {
            page,
            pageSize,
            q,
            categorySlug: categorySlug || null,
            status: status || null,
            stockState: stockState || null,
            sort,
            exportAll,
          } as never,
        })
      }
      filters={
        <>
          <input
            className={input}
            placeholder="Buscar em todos os produtos…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            aria-label="Buscar produtos no servidor"
          />
          <select
            className={input}
            value={categorySlug}
            onChange={(e) => setCategorySlug(e.target.value)}
            aria-label="Departamento"
          >
            <option value="">Todos os departamentos</option>
            {categories.map((c) => (
              <option key={c.slug} value={c.slug}>
                {c.name}
              </option>
            ))}
          </select>
          <select
            className={input}
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            aria-label="Situação do produto"
          >
            <option value="">Todas as situações</option>
            <option value="active">Ativos</option>
            <option value="inactive">Inativos</option>
            <option value="archived">Arquivados</option>
          </select>
          <select
            className={input}
            value={stockState}
            onChange={(e) => setStockState(e.target.value)}
            aria-label="Estado de estoque"
          >
            <option value="">Estoque: todos</option>
            <option value="available">Disponível</option>
            <option value="out_of_stock">Esgotado</option>
            <option value="unknown">Desconhecido</option>
          </select>
          <select
            className={input}
            value={sort}
            onChange={(e) => setSort(e.target.value)}
            aria-label="Ordenar produtos"
          >
            <option value="name">Nome A–Z</option>
            <option value="name_desc">Nome Z–A</option>
            <option value="price_asc">Menor preço</option>
            <option value="price_desc">Maior preço</option>
            <option value="stock_asc">Menor disponível</option>
            <option value="stock_desc">Maior disponível</option>
            <option value="updated_desc">Atualizados</option>
          </select>
        </>
      }
      columns={[
        {
          label: "Produto",
          render: (r) => (
            <>
              <strong>{rowText(r, "name")}</strong>
              <span className="block text-xs text-muted-foreground">
                {rowText(r, "brand")} · {rowText(r, "id")} · {rowText(r, "category_slug")}
              </span>
            </>
          ),
        },
        { label: "Preço", render: (r) => rowBrl(r, "price") },
        { label: "Estoque", render: stockBreakdown },
        { label: "Situação", render: (r) => rowText(r, "status") },
      ]}
      onRowAction={(row) => (
        <button type="button" className={btn2} onClick={() => onEdit(row)}>
          Editar
        </button>
      )}
    />
  );
}

export function AdminVariantsPaged() {
  const fetchFn = useServerFn(listAdminVariantsPage);
  const [q, setQ] = useState("");
  const [productId, setProductId] = useState("");
  const [status, setStatus] = useState("");
  const [stockState, setStockState] = useState("");
  const [sort, setSort] = useState("name");
  const [selected, setSelected] = useState<string[]>([]);
  return (
    <PagedTable
      title="Variações (paginação no servidor)"
      queryKey="variants"
      filterKey={JSON.stringify({ q, productId, status, stockState, sort })}
      selected={selected}
      onSelectedChange={setSelected}
      rowId={(r) => String(r["id"])}
      exportName="mercado-matos-variacoes-filtradas.csv"
      fetchPage={({ page, pageSize, exportAll }) =>
        fetchFn({
          data: {
            page,
            pageSize,
            q,
            productId: productId.trim() || null,
            status: status || null,
            stockState: stockState || null,
            sort,
            exportAll,
          } as never,
        })
      }
      filters={
        <>
          <input
            className={input}
            placeholder="Buscar variação/produto…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            aria-label="Buscar variações no servidor"
          />
          <input
            className={input}
            placeholder="Código do produto"
            value={productId}
            onChange={(e) => setProductId(e.target.value)}
            aria-label="Filtrar por código do produto"
          />
          <select
            className={input}
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            aria-label="Situação da variação"
          >
            <option value="">Todas as situações</option>
            <option value="active">Ativas</option>
            <option value="inactive">Inativas</option>
            <option value="archived">Arquivadas</option>
          </select>
          <select
            className={input}
            value={stockState}
            onChange={(e) => setStockState(e.target.value)}
            aria-label="Estado de estoque da variação"
          >
            <option value="">Estoque: todos</option>
            <option value="available">Disponível</option>
            <option value="out_of_stock">Esgotado</option>
            <option value="unknown">Desconhecido</option>
          </select>
          <select
            className={input}
            value={sort}
            onChange={(e) => setSort(e.target.value)}
            aria-label="Ordenar variações"
          >
            <option value="name">Nome</option>
            <option value="price_asc">Menor preço</option>
            <option value="price_desc">Maior preço</option>
            <option value="stock_asc">Menor disponível</option>
            <option value="stock_desc">Maior disponível</option>
          </select>
        </>
      }
      columns={[
        {
          label: "Variação",
          render: (r) => (
            <>
              <strong>{rowText(r, "name")}</strong>
              <span className="block text-xs text-muted-foreground">
                {rowText(r, "product_name")} · {rowText(r, "id")}
              </span>
            </>
          ),
        },
        { label: "Preço", render: (r) => rowBrl(r, "price") },
        { label: "Estoque", render: stockBreakdown },
        { label: "Situação", render: (r) => rowText(r, "status") },
      ]}
    />
  );
}

export function AdminOrdersPaged({ onOpen }: { onOpen: (orderId: string) => void }) {
  const fetchFn = useServerFn(listAdminOrdersPage);
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [sort, setSort] = useState("created_desc");
  const [selected, setSelected] = useState<string[]>([]);
  return (
    <PagedTable
      title="Pedidos (consulta completa paginada no servidor)"
      queryKey="orders"
      filterKey={JSON.stringify({ q, status, from, to, sort })}
      selected={selected}
      onSelectedChange={setSelected}
      rowId={(r) => String(r["id"])}
      exportName="mercado-matos-pedidos-filtrados.csv"
      fetchPage={({ page, pageSize, exportAll }) =>
        fetchFn({
          data: {
            page,
            pageSize,
            q,
            status: status || null,
            from: from || null,
            to: to || null,
            sort,
            exportAll,
          } as never,
        })
      }
      filters={
        <>
          <input
            className={input}
            placeholder="Buscar nº, cliente ou telefone…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            aria-label="Buscar pedidos no servidor"
          />
          <select
            className={input}
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            aria-label="Situação do pedido"
          >
            <option value="">Todas as situações</option>
            {[
              "pending_confirmation",
              "confirmed",
              "preparing",
              "ready_for_delivery",
              "out_for_delivery",
              "delivered",
              "cancelled",
            ].map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
          <label className="text-sm">
            Entrega de{" "}
            <input
              type="date"
              className={input}
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
          </label>
          <label className="text-sm">
            até{" "}
            <input
              type="date"
              className={input}
              value={to}
              onChange={(e) => setTo(e.target.value)}
            />
          </label>
          <select
            className={input}
            value={sort}
            onChange={(e) => setSort(e.target.value)}
            aria-label="Ordenar pedidos"
          >
            <option value="created_desc">Mais recentes</option>
            <option value="created_asc">Mais antigos</option>
            <option value="total_desc">Maior total</option>
            <option value="total_asc">Menor total</option>
            <option value="delivery_asc">Data de entrega</option>
          </select>
        </>
      }
      columns={[
        {
          label: "Pedido",
          render: (r) => (
            <>
              <strong>#{rowText(r, "order_number")}</strong>
              <span className="block text-xs text-muted-foreground">
                {rowText(r, "customer_name")} · {rowText(r, "customer_phone")}
              </span>
            </>
          ),
        },
        { label: "Total", render: (r) => rowBrl(r, "total") },
        {
          label: "Situação",
          render: (r) => `${rowText(r, "status")} · ${rowText(r, "operational_status")}`,
        },
        {
          label: "Entrega",
          render: (r) => `${rowText(r, "delivery_date")} ${rowText(r, "delivery_slot")}`,
        },
        {
          label: "Criado em",
          render: (r) =>
            rowText(r, "created_at") === "—"
              ? "—"
              : new Date(String(r["created_at"])).toLocaleString("pt-BR"),
        },
      ]}
      onRowAction={(row) => (
        <button type="button" className={btn} onClick={() => onOpen(String(row["id"]))}>
          Abrir
        </button>
      )}
    />
  );
}
