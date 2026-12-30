import { useState } from "react";
import { STORE_SLUG } from "@/config/store";
import { useMutation } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { importAdminProducts, type ProductInput } from "@/lib/admin.functions";
import { previewCSV, exportCSV } from "@/lib/product-csv";

export function ProductCSVPanel({
  products,
  onSaved,
}: {
  products: ProductInput[];
  onSaved: () => void;
}) {
  const [text, setText] = useState("");
  const [fileError, setFileError] = useState("");
  const preview = text ? previewCSV(text, products) : null;
  const run = useServerFn(importAdminProducts);
  const mutation = useMutation({
    mutationFn: () => run({ data: { text } }),
    onSuccess: () => {
      setText("");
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
        <p role="status" className="text-sm">
          {mutation.data.count} produtos importados.
        </p>
      )}
    </section>
  );
}
