import { useState } from "react";
import { STORE_NAME } from "@/config/store";
import { Loading } from "@/components/Loading";
import { useQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import { Gift } from "lucide-react";
import { formatBRL } from "@/data/products";
import { LOYALTY } from "@/config/loyalty";
import { useCart } from "@/lib/cart";
import { fetchLoyalty, fetchLoyaltyBalance } from "@/lib/engagement";
import { KIND_LABEL, pointsToBRL, simulateOrder, summarize } from "@/lib/loyalty";

export function Loyalty({ userId }: { userId: string }) {
  const {
    data = [],
    isLoading,
    isError,
  } = useQuery({ queryKey: ["loyalty", userId], queryFn: fetchLoyalty });
  const { subtotal: cartSubtotal } = useCart();
  const [amount, setAmount] = useState("");
  // Saldo oficial vem do banco; o cálculo local é só reserva enquanto carrega.
  const { data: serverBalance } = useQuery({
    queryKey: ["loyalty-balance", userId],
    queryFn: fetchLoyaltyBalance,
  });
  const s = serverBalance ?? summarize(data);
  const simValue = amount ? Number(amount.replace(",", ".")) : cartSubtotal;
  const sim = simulateOrder(Number.isFinite(simValue) ? simValue : 0, s.available);

  return (
    <section className="rounded-2xl border border-border bg-card p-6">
      <h2 className="flex items-center gap-2 font-bold text-foreground">
        <Gift className="size-5 text-primary" /> Pontos {STORE_NAME}
      </h2>
      <p className="mt-1 rounded-md bg-accent px-3 py-2 text-xs text-accent-foreground">
        Os pontos de cada pedido aparecem como "aguardando" e são creditados automaticamente quando
        a loja confirma o pedido. O saldo é calculado pela loja e não pode ser alterado pelo site. O
        resgate como desconto ainda não está ativo.
      </p>

      <div className="mt-4 grid gap-3 sm:grid-cols-3">
        <Stat
          label="Saldo disponível"
          value={`${s.available} pts`}
          hint={`≈ ${formatBRL(pointsToBRL(s.available))}`}
        />
        <Stat
          label="Aguardando confirmação"
          value={`${s.pending} pts`}
          hint="Pedidos ainda não confirmados"
        />
        <Stat
          label="Total já acumulado"
          value={`${s.earnedTotal} pts`}
          hint="Benefícios recebidos"
        />
      </div>

      <div className="mt-5 rounded-xl border border-border p-4">
        <h3 className="text-sm font-semibold">Simular um pedido</h3>
        <label className="mt-2 block text-xs font-medium">
          Valor dos produtos (vazio = seu carrinho atual: {formatBRL(cartSubtotal)})
          <input
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value.replace(/[^0-9.,]/g, ""))}
            placeholder="Ex.: 200"
            className="mt-1 h-10 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus:border-primary sm:w-48"
          />
        </label>
        <ul className="mt-3 space-y-1 text-sm">
          <li>
            Você ganharia <strong>{sim.earnPoints} pontos</strong> (≈ {formatBRL(sim.earnValue)})
            após a confirmação.
          </li>
          <li>
            {sim.redeem.points > 0
              ? `Com seu saldo, poderia abater até ${formatBRL(sim.redeem.value)} (${sim.redeem.points} pts).`
              : `Resgate disponível a partir de ${LOYALTY.minRedeemPoints} pontos.`}
            {!sim.redemptionEnabled && " (Resgate ainda não ativo.)"}
          </li>
        </ul>
      </div>

      <div className="mt-5">
        <h3 className="text-sm font-semibold">Regras</h3>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-muted-foreground">
          <li>
            {LOYALTY.pointsPerReal} ponto a cada R$ 1,00 em produtos (frete não conta), somente em
            pedidos confirmados.
          </li>
          <li>{LOYALTY.pointsPerRealRedeemed} pontos valem R$ 1,00 de desconto.</li>
          <li>
            Resgate mínimo de {LOYALTY.minRedeemPoints} pontos, limitado a{" "}
            {Math.round(LOYALTY.maxRedeemShareOfOrder * 100)}% do valor dos produtos.
          </li>
          <li>Os pontos valem por {LOYALTY.expirationMonths} meses.</li>
          <li>Pedidos cancelados não geram pontos.</li>
          {s.expired > 0 && <li>{s.expired} pontos seus já expiraram.</li>}
        </ul>
      </div>

      <div className="mt-5">
        <h3 className="text-sm font-semibold">Histórico</h3>
        {isLoading ? (
          <Loading className="mt-2" />
        ) : isError ? (
          <p className="mt-2 text-sm text-destructive">Não foi possível carregar o histórico.</p>
        ) : data.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">Nenhuma movimentação ainda.</p>
        ) : (
          <ul className="mt-2 divide-y divide-border text-sm">
            {data.map((t) => (
              <li key={t.id} className="flex items-center justify-between gap-3 py-2">
                <div>
                  <p className="font-medium">{KIND_LABEL[t.kind]}</p>
                  <p className="text-xs text-muted-foreground">
                    {format(new Date(t.created_at), "dd/MM/yyyy")} · {t.description}
                    {t.status !== "confirmed" &&
                      ` · ${t.status === "pending" ? "pendente" : "cancelado"}`}
                  </p>
                </div>
                <span
                  className={`font-semibold ${t.points > 0 ? "text-primary" : "text-muted-foreground"}`}
                >
                  {t.points > 0 ? "+" : ""}
                  {t.points}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className="rounded-xl border border-border p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-lg font-bold text-foreground">{value}</p>
      <p className="text-[11px] text-muted-foreground">{hint}</p>
    </div>
  );
}
