import { useState } from "react";
import { STORE_SLUG } from "@/config/store";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import {
  importAdminProducts,
  listProductImportBatches,
  type ProductInput,
} from "@/lib/admin.functions";
import { previewCSV, exportCSV } from "@/lib/product-csv";

export function ProductCSVPanel({
  products,
  onSaved,
}: {
  products: ProductInput[];
  onSaved: () => void;
}) {
  const [text, setText] = useState("");
  const [fileName, setFileName] = useState<string | undefined>(undefined);
  const [fileError, setFileError] = useState("");
  const [historyPage, setHistoryPage] = useState(1);
  const qc = useQueryClient();
  const historyFn = useServerFn(listProductImportBatches);
  const history = useQuery({
    queryKey: ["admin", "product-import-batches", historyPage],
    queryFn: () => historyFn({ data: { page: historyPage, pageSize: 10 } }),
    retry: false,
  });
  const preview = text ? previewCSV(text, products) : null;
  const run = useServerFn(importAdminProducts);
  const mutation = useMutation({
    mutationFn: () => run({ data: { text, ...(fileName ? { fileName } : {}) } }),
    onSuccess: () => {
      setText("");
      setFileName(undefined);
      void qc.invalidateQueries({ queryKey: ["admin", "product-import-batches"] });
      onSaved();
    },
  });
  return (
    <section className="space-y-3 rounded-xl border border-border bg-card p-4">
      <h2 className="font-semibold">Importar e exportar CSV</h2>
      <p className="text-sm text-muted-foreground">
        Atualiza por ID ou SKU; novos produtos precisam de ID, nome, marca, departamento, preço e
        unidade (kg, un, pct). Campos desconhecidos ficam vazios. Novos produtos sem situação ficam
        inativos. Até 500 linhas / 2 MB. Baixe o catálogo para usar como modelo.
      </p>
      <div className="flex flex-wrap gap-3">
        <button
          type="button"
          className="min-h-11 rounded-lg border border-border px-4 text-sm"
          onClick={() => {
            const blob = new Blob([exportCSV(products)], { type: "text/csv;charset=utf-8" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = `${STORE_SLUG}-produtos.csv`;
            a.click();
            URL.revokeObjectURL(url);
          }}
        >
          Exportar catálogo
        </button>
        <label className="text-sm">
          Selecionar CSV
          <input
            type="file"
            accept=".csv,text/csv"
            className="block max-w-full text-sm"
            disabled={mutation.isPending}
            onChange={async (e) => {
              const f = e.target.files?.[0];
              setFileError("");
              setText("");
              setFileName(f?.name);
              mutation.reset();
              if (!f) return;
              if (f.size > 2_000_000) {
                setFileError("O arquivo deve ter no máximo 2 MB.");
                return;
              }
              try {
                setText(await f.text());
              } catch {
                setFileError("Não foi possível ler o arquivo.");
              }
            }}
          />
        </label>
      </div>
      {fileError && (
        <p role="alert" className="text-sm text-destructive">
          {fileError}
        </p>
      )}
      {preview && (
        <>
          <p className="text-sm">
            {preview.products.length} produtos válidos · {preview.errors.length} erros
          </p>
          {preview.ignoredColumns.length > 0 && (
            <p
              role="alert"
              className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-sm"
            >
              Colunas ignoradas: {preview.ignoredColumns.join(", ")}. Elas não serão gravadas.
            </p>
          )}
          {preview.warnings.length > 0 && (
            <div
              role="alert"
              className="max-h-48 overflow-auto rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-sm"
            >
              <strong>Avisos da importação</strong>
              {preview.warnings.map((w, i) => (
                <p key={i}>{w}</p>
              ))}
            </div>
          )}
          {preview.errors.length > 0 && (
            <div role="alert" className="max-h-48 overflow-auto text-sm text-destructive">
              {preview.errors.map((e, i) => (
                <p key={i}>{e}</p>
              ))}
            </div>
          )}
          <div className="max-h-64 overflow-auto rounded-lg border border-border">
            <table className="w-full text-left text-sm">
              <thead>
                <tr>
                  <th scope="col" className="p-2">
                    Ação
                  </th>
                  <th scope="col" className="p-2">
                    ID / SKU
                  </th>
                  <th scope="col" className="p-2">
                    Produto
                  </th>
                  <th scope="col" className="p-2">
                    Preço
                  </th>
                  <th scope="col" className="p-2">
                    Situação
                  </th>
                </tr>
              </thead>
              <tbody>
                {preview.products.map((p, i) => (
                  <tr key={p.id} className="border-t border-border">
                    <td className="p-2">{preview.actions[i]}</td>
                    <td className="p-2">
                      {p.id} / {p.sku}
                    </td>
                    <td className="p-2">{p.name}</td>
                    <td className="p-2">{p.price}</td>
                    <td className="p-2">
                      {p.status === "active"
                        ? "Ativo"
                        : p.status === "archived"
                          ? "Arquivado"
                          : "Inativo"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <button
            type="button"
            disabled={mutation.isPending || !!preview.errors.length || !preview.products.length}
            onClick={() => mutation.mutate()}
            className="min-h-11 rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground disabled:opacity-50"
          >
            {mutation.isPending ? "Importando..." : "Confirmar importação"}
          </button>
        </>
      )}
      {mutation.error && (
        <p role="alert" className="whitespace-pre-line text-sm text-destructive">
          {mutation.error.message}
        </p>
      )}
      {mutation.data && (
        <div role="status" className="space-y-1 rounded-md border border-border p-3 text-sm">
          <p>
            Lote integral concluído: {mutation.data.created} criado(s), {mutation.data.updated}{" "}
            atualizado(s), {mutation.data.count} no total
            {mutation.data.batchId ? ` · lote ${mutation.data.batchId}` : ""}.
          </p>
          {mutation.data.ignoredColumns.length > 0 && (
            <p>Colunas ignoradas: {mutation.data.ignoredColumns.join(", ")}.</p>
          )}
          {mutation.data.warnings.map((w, i) => (
            <p key={i}>{w}</p>
          ))}
        </div>
      )}
      <div className="border-t border-border pt-3">
        <h3 className="font-semibold">Histórico de lotes</h3>
        {history.isLoading ? (
          <p className="text-sm text-muted-foreground">Carregando histórico…</p>
        ) : history.isError ? (
          <p role="alert" className="text-sm text-destructive">
            {history.error instanceof Error
              ? history.error.message
              : "Histórico requer a migration 0037 aplicada."}
          </p>
        ) : (
          <>
            <ul className="mt-2 divide-y divide-border text-sm">
              {(history.data?.rows ?? []).map((row, i) => {
                const warnings = Array.isArray(row["warnings"]) ? row["warnings"] : [];
                const errors = Array.isArray(row["errors"]) ? row["errors"] : [];
                const ignored = Array.isArray(row["ignored_columns"]) ? row["ignored_columns"] : [];
                return (
                  <li key={String(row["id"] ?? i)} className="py-2">
                    <strong>{row["status"] === "completed" ? "Concluído" : "Falhou"}</strong> ·{" "}
                    {row["created_at"]
                      ? new Date(String(row["created_at"])).toLocaleString("pt-BR")
                      : "—"}{" "}
                    · {String(row["total_rows"] ?? 0)} linha(s) ·{" "}
                    {String(row["created_count"] ?? 0)} criado(s) ·{" "}
                    {String(row["updated_count"] ?? 0)} atualizado(s)
                    {row["file_name"] ? ` · ${String(row["file_name"])}` : ""}
                    {ignored.length > 0 && (
                      <span className="block text-muted-foreground">
                        Colunas ignoradas: {ignored.join(", ")}
                      </span>
                    )}
                    {warnings.map((w, j) => (
                      <span key={j} className="block text-muted-foreground">
                        {String(w)}
                      </span>
                    ))}
                    {errors.map((e, j) => (
                      <span key={j} className="block text-destructive">
                        {String(e)}
                      </span>
                    ))}
                  </li>
                );
              })}
              {(history.data?.rows ?? []).length === 0 && (
                <li className="py-2 text-muted-foreground">Nenhum lote importado ainda.</li>
              )}
            </ul>
            <div className="mt-2 flex items-center gap-3 text-sm">
              <button
                type="button"
                className="rounded-md border border-border px-3 py-1.5 disabled:opacity-50"
                disabled={historyPage <= 1}
                onClick={() => setHistoryPage((p) => Math.max(1, p - 1))}
              >
                Anterior
              </button>
              <span>
                Página {historyPage} · {history.data?.total ?? 0} lote(s)
              </span>
              <button
                type="button"
                className="rounded-md border border-border px-3 py-1.5 disabled:opacity-50"
                disabled={historyPage * 10 >= (history.data?.total ?? 0)}
                onClick={() => setHistoryPage((p) => p + 1)}
              >
                Próxima
              </button>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
