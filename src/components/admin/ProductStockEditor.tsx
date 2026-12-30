import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { adjustStock, getStockOverview, listStockMovements } from "@/lib/stock.functions";

const input = "w-full rounded-md border border-input bg-background px-3 py-2 text-sm";
const btn =
  "rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50";
const btn2 = "rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted";

type Action = "entry" | "exit" | "loss" | "inventory" | "block" | "unblock";
const ACTION_LABEL: Record<Action, string> = {
  entry: "Entrada",
  exit: "Saída",
  loss: "Perda",
  inventory: "Inventário (saldo contado)",
  block: "Bloquear unidades",
  unblock: "Desbloquear unidades",
};

const fmt = (v: number | null | undefined) =>
  v == null ? "desconhecido" : v.toLocaleString("pt-BR", { maximumFractionDigits: 3 });

/**
 * Estoque de produto existente: somente leitura no cadastro, com a quebra
 * físico/reservado/bloqueado/disponível/mínimo e ações de movimentação
 * existentes (adjustStock/listStockMovements). Nunca edita saldo direto.
 */
export function ProductStockEditor({ productId }: { productId: string }) {
  const qc = useQueryClient();
  const overviewFn = useServerFn(getStockOverview);
  const movementsFn = useServerFn(listStockMovements);
  const adjustFn = useServerFn(adjustStock);
  const [target, setTarget] = useState<string>(""); // "" produto, senão variant_id
  const [action, setAction] = useState<Action>("entry");
  const [qty, setQty] = useState("");
  const [reason, setReason] = useState("");
  const [showMovements, setShowMovements] = useState(false);

  const overview = useQuery({
    queryKey: ["admin", "product-stock", productId],
    queryFn: () =>
      overviewFn({ data: { search: productId, status: "all", limit: 1000, offset: 0 } as never }),
    retry: false,
  });
  const balances = useMemo(
    () => (overview.data?.items ?? []).filter((i) => i.product_id === productId),
    [overview.data, productId],
  );
  const movements = useQuery({
    queryKey: ["admin", "product-stock-movements", productId],
    queryFn: () => movementsFn({ data: { product_id: productId, limit: 50, offset: 0 } as never }),
    enabled: showMovements,
    retry: false,
  });

  const mutation = useMutation({
    mutationFn: () => {
      const quantity = Number(qty.replace(",", "."));
      if (!Number.isFinite(quantity) || quantity < 0 || (action !== "inventory" && quantity === 0))
        throw new Error("Informe uma quantidade válida.");
      if (reason.trim().length < 3) throw new Error("Informe o motivo da movimentação.");
      return adjustFn({
        data: {
          product_id: productId,
          ...(target ? { variant_id: target } : {}),
          movement_type: action === "inventory" ? "adjustment" : action,
          ...(action === "inventory" ? { mode: "set" as const } : {}),
          quantity,
          reason: reason.trim(),
          idempotency_key: `ui-${productId}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
        } as never,
      });
    },
    onSuccess: () => {
      setQty("");
      setReason("");
      void qc.invalidateQueries({ queryKey: ["admin", "product-stock", productId] });
      void qc.invalidateQueries({ queryKey: ["admin", "product-stock-movements", productId] });
      void qc.invalidateQueries({ queryKey: ["admin", "products"] });
      void qc.invalidateQueries({ queryKey: ["admin", "stock"] });
    },
  });

  return (
    <fieldset className="space-y-3 rounded-lg border border-border p-3 md:col-span-3">
      <legend className="px-2 text-sm font-semibold">Estoque (somente leitura no cadastro)</legend>
      <p className="text-xs text-muted-foreground">
        O saldo não é editado aqui: entrada, saída, perda, inventário e bloqueio geram movimentação
        auditável. Produto novo usa o estoque inicial do cadastro.
      </p>
      {overview.isLoading ? (
        <p className="text-sm text-muted-foreground">Carregando saldo…</p>
      ) : overview.isError ? (
        <p role="alert" className="text-sm text-destructive">
          Não foi possível carregar a quebra de estoque:{" "}
          {overview.error instanceof Error ? overview.error.message : "tente de novo."}
        </p>
      ) : balances.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          Sem saldo controlado para este produto (estoque desconhecido, não zero).
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-muted text-left">
              <tr>
                {["Item", "Físico", "Reservado", "Bloqueado", "Disponível", "Mínimo"].map((h) => (
                  <th key={h} scope="col" className="p-2">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {balances.map((b) => (
                <tr key={`${b.product_id}-${b.variant_id ?? "produto"}`} className="border-t">
                  <td className="p-2">{b.variant_name ?? b.product_name ?? "Produto"}</td>
                  <td className="p-2">{fmt(b.physical_qty)}</td>
                  <td className="p-2">{fmt(b.reserved_qty)}</td>
                  <td className="p-2">{fmt(b.blocked_qty)}</td>
                  <td className="p-2 font-semibold">{fmt(b.available_qty)}</td>
                  <td className="p-2">{fmt(b.min_stock)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="grid gap-3 md:grid-cols-4">
        <label className="text-sm">
          Item
          <select className={input} value={target} onChange={(e) => setTarget(e.target.value)}>
            <option value="">Produto (sem variação)</option>
            {balances
              .filter((b) => b.variant_id)
              .map((b) => (
                <option key={b.variant_id} value={b.variant_id ?? ""}>
                  {b.variant_name ?? b.variant_id}
                </option>
              ))}
          </select>
        </label>
        <label className="text-sm">
          Ação
          <select
            className={input}
            value={action}
            onChange={(e) => setAction(e.target.value as Action)}
          >
            {(Object.keys(ACTION_LABEL) as Action[]).map((a) => (
              <option key={a} value={a}>
                {ACTION_LABEL[a]}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm">
          {action === "inventory" ? "Saldo contado" : "Quantidade"}
          <input
            className={input}
            inputMode="decimal"
            value={qty}
            onChange={(e) => setQty(e.target.value)}
            placeholder="Ex.: 10"
          />
        </label>
        <label className="text-sm">
          Motivo
          <input
            className={input}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Ex.: entrada de mercadoria"
          />
        </label>
      </div>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={btn}
          disabled={mutation.isPending}
          onClick={() => mutation.mutate()}
        >
          {mutation.isPending ? "Registrando…" : "Registrar movimentação"}
        </button>
        <button
          type="button"
          className={btn2}
          aria-expanded={showMovements}
          onClick={() => setShowMovements((v) => !v)}
        >
          {showMovements ? "Ocultar movimentações" : "Consultar movimentações"}
        </button>
      </div>
      {mutation.isSuccess && (
        <p role="status" className="text-sm">
          Movimentação registrada; saldo atualizado acima.
        </p>
      )}
      {mutation.error && (
        <p role="alert" className="text-sm text-destructive">
          {mutation.error instanceof Error ? mutation.error.message : "Falha na movimentação."}
        </p>
      )}
      {showMovements &&
        (movements.isLoading ? (
          <p className="text-sm text-muted-foreground">Carregando movimentações…</p>
        ) : movements.isError ? (
          <p role="alert" className="text-sm text-destructive">
            {movements.error instanceof Error
              ? movements.error.message
              : "Não foi possível carregar as movimentações."}
          </p>
        ) : (
          <ul className="max-h-64 divide-y divide-border overflow-auto text-sm">
            {(movements.data?.items ?? []).map((m) => (
              <li key={m.id} className="py-2">
                <strong>{m.movement_label}</strong> ·{" "}
                {new Date(m.created_at).toLocaleString("pt-BR")} · físico {fmt(m.qty_delta)} ·
                reservado {fmt(m.reserved_delta)} · bloqueado {fmt(m.blocked_delta)}
                {m.reason ? <span className="text-muted-foreground"> · {m.reason}</span> : null}
              </li>
            ))}
            {(movements.data?.items ?? []).length === 0 && (
              <li className="py-2 text-muted-foreground">Nenhuma movimentação registrada.</li>
            )}
          </ul>
        ))}
    </fieldset>
  );
}
