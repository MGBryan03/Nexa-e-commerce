import { LOYALTY } from "@/config/loyalty";

export type LoyaltyKind = "earn" | "redeem" | "expire" | "adjust";
export type LoyaltyStatus = "pending" | "confirmed" | "cancelled";
export type LoyaltyTx = {
  id: string;
  kind: LoyaltyKind;
  points: number;
  status: LoyaltyStatus;
  description: string;
  order_ref: string | null;
  created_at: string;
  confirmed_at?: string | null;
};

export const KIND_LABEL: Record<LoyaltyKind, string> = {
  earn: "Pontos ganhos",
  redeem: "Resgate",
  expire: "Pontos expirados",
  adjust: "Ajuste da loja",
};

/** Pontos que um pedido geraria (apenas após confirmação pela loja). */
export function pointsForOrder(subtotal: number) {
  if (!(subtotal > 0)) return 0;
  return Math.floor(subtotal * LOYALTY.pointsPerReal);
}

/** Valor em reais de uma quantidade de pontos. */
export function pointsToBRL(points: number) {
  return Math.floor((Math.max(0, points) / LOYALTY.pointsPerRealRedeemed) * 100) / 100;
}

/**
 * Saldo disponível: só movimentações confirmadas contam; pendentes aparecem separadas.
 * Pontos ganhos expiram após LOYALTY.expirationMonths; débitos (resgates) consomem os mais antigos.
 * Mesmo cálculo da função `loyalty_balance` do banco, que é a fonte oficial do saldo.
 */
export function summarize(txs: LoyaltyTx[], now = new Date()) {
  const cutoff = new Date(now);
  cutoff.setMonth(cutoff.getMonth() - LOYALTY.expirationMonths);
  let earned = 0;
  let oldEarned = 0;
  let debits = 0;
  let credits = 0;
  let pending = 0;
  for (const t of txs) {
    if (t.status === "confirmed") {
      if (t.kind === "earn") {
        earned += t.points;
        if (new Date(t.confirmed_at ?? t.created_at) < cutoff) oldEarned += t.points;
      } else if (t.points < 0) debits += -t.points;
      else credits += t.points;
    } else if (t.status === "pending" && t.kind === "earn") pending += t.points;
  }
  const expired = Math.max(0, oldEarned - debits);
  return {
    available: Math.max(0, earned + credits - debits - expired),
    pending,
    earnedTotal: earned,
    expired,
  };
}

/** Quanto do saldo poderia ser usado num pedido (simulação; resgate real desligado na configuração). */
export function maxRedeemable(balance: number, subtotal: number) {
  if (balance < LOYALTY.minRedeemPoints || !(subtotal > 0)) return { points: 0, value: 0 };
  const capValue = Math.floor(subtotal * LOYALTY.maxRedeemShareOfOrder * 100) / 100;
  const capPoints = Math.floor(capValue * LOYALTY.pointsPerRealRedeemed);
  const points = Math.min(balance, capPoints);
  return { points, value: pointsToBRL(points) };
}

export function simulateOrder(subtotal: number, balance: number) {
  const earn = pointsForOrder(subtotal);
  return {
    earnPoints: earn,
    earnValue: pointsToBRL(earn),
    redeem: maxRedeemable(balance, subtotal),
    redemptionEnabled: LOYALTY.redemptionEnabled,
  };
}
