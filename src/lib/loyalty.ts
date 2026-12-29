import { LOYALTY } from "@/config/loyalty";

/**
 * Core puro de fidelidade (Fase 32). O banco (`loyalty_settings`,
 * `loyalty_balance`, `place_order_loyalty`) é a fonte oficial; aqui ficam
 * as mesmas regras para simulação/exibição, sem acesso a rede.
 */

export type LoyaltyKind = "earn" | "redeem" | "expire" | "adjust" | "bonus" | "reward" | "reversal";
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
  expires_at?: string | null;
  campaign_id?: string | null;
  reward_id?: string | null;
  reversal_of?: string | null;
};

export const KIND_LABEL: Record<LoyaltyKind, string> = {
  earn: "Pontos ganhos",
  redeem: "Resgate",
  expire: "Pontos expirados",
  adjust: "Ajuste da loja",
  bonus: "Bônus de campanha",
  reward: "Recompensa",
  reversal: "Estorno",
};

export type LoyaltySettings = {
  active: boolean;
  pointsPerReal: number;
  pointsPerRealRedeemed: number;
  minRedeemPoints: number;
  maxRedeemShareOfOrder: number;
  expirationMonths: number;
  redemptionEnabled: boolean;
  schedulerEnabled?: boolean;
  schedulerStatus?: string;
};

/** Fallback = seed confirmado, enquanto a 0023 não é aplicada/lida. */
export const DEFAULT_LOYALTY_SETTINGS: LoyaltySettings = {
  active: true,
  pointsPerReal: LOYALTY.pointsPerReal,
  pointsPerRealRedeemed: LOYALTY.pointsPerRealRedeemed,
  minRedeemPoints: LOYALTY.minRedeemPoints,
  maxRedeemShareOfOrder: LOYALTY.maxRedeemShareOfOrder,
  expirationMonths: LOYALTY.expirationMonths,
  redemptionEnabled: LOYALTY.redemptionEnabled,
};

export type LoyaltyTier = {
  id: string;
  name: string;
  min_lifetime_points: number;
  multiplier: number;
  benefit: string | null;
  active: boolean;
  sort_order: number;
};

export type LoyaltyReward = {
  id: string;
  name: string;
  description: string | null;
  points_cost: number;
  discount_type: "percent" | "fixed" | "free_shipping";
  value: number | null;
  starts_at: string | null;
  ends_at: string | null;
  stock: number | null;
  limit_per_user: number | null;
  active: boolean;
  sort_order: number;
};

export type LoyaltyCampaign = {
  id: string;
  name: string;
  description: string | null;
  multiplier: number;
  bonus_points: number;
  min_subtotal: number;
  starts_at: string | null;
  ends_at: string | null;
  active: boolean;
};

/**
 * Nível vigente para um total de pontos acumulados na vida: só níveis
 * ATIVOS contam (seed nasce inativo, sem benefício fictício); vale o de
 * maior `min_lifetime_points` que o cliente já atingiu.
 */
export function tierForPoints(
  lifetimePoints: number,
  tiers: readonly LoyaltyTier[],
): LoyaltyTier | null {
  const eligible = tiers
    .filter((t) => t.active && t.min_lifetime_points <= Math.max(0, lifetimePoints))
    .sort((a, b) => b.min_lifetime_points - a.min_lifetime_points || a.sort_order - b.sort_order);
  return eligible[0] ?? null;
}

/** Próximo nível ativo ainda não atingido (para exibição honesta). */
export function nextTierForPoints(
  lifetimePoints: number,
  tiers: readonly LoyaltyTier[],
): LoyaltyTier | null {
  const upcoming = tiers
    .filter((t) => t.active && t.min_lifetime_points > Math.max(0, lifetimePoints))
    .sort((a, b) => a.min_lifetime_points - b.min_lifetime_points || a.sort_order - b.sort_order);
  return upcoming[0] ?? null;
}

/** Pontos que um pedido geraria (base = subtotal - desconto; frete fora). */
export function pointsForOrder(
  baseAmount: number,
  settings: LoyaltySettings = DEFAULT_LOYALTY_SETTINGS,
  multiplier = 1,
) {
  if (!(baseAmount > 0)) return 0;
  return Math.floor(baseAmount * settings.pointsPerReal * multiplier);
}

/** Valor em centavos de um resgate direto de pontos (piso, igual ao banco). */
export function pointsToCents(
  points: number,
  settings: LoyaltySettings = DEFAULT_LOYALTY_SETTINGS,
) {
  if (!(points > 0)) return 0;
  return Math.floor((points * 100) / settings.pointsPerRealRedeemed);
}

/** Valor em reais de uma quantidade de pontos. */
export function pointsToBRL(points: number, settings: LoyaltySettings = DEFAULT_LOYALTY_SETTINGS) {
  return pointsToCents(points, settings) / 100;
}

/**
 * Teto do resgate direto em centavos: fração da base
 * (subtotal - desconto promo de mercadoria), piso — mesma conta do
 * `place_order_loyalty`. Recompensa não usa este teto (custo próprio).
 */
export function redeemCapCents(
  baseCents: number,
  settings: LoyaltySettings = DEFAULT_LOYALTY_SETTINGS,
) {
  if (!(baseCents > 0)) return 0;
  return Math.floor(baseCents * settings.maxRedeemShareOfOrder);
}

/** Desconto em centavos de uma recompensa sobre a base/frete atuais. */
export function rewardDiscountCents(
  reward: Pick<LoyaltyReward, "discount_type" | "value">,
  baseCents: number,
  deliveryFeeCents = 0,
) {
  if (reward.discount_type === "free_shipping") return Math.max(0, deliveryFeeCents);
  if (reward.value == null || !(baseCents > 0)) return 0;
  if (reward.discount_type === "percent") return Math.floor((baseCents * reward.value) / 100);
  return Math.min(Math.round(reward.value * 100), baseCents);
}

/** Recompensa vigente agora (ativa e dentro da janela)? */
export function isRewardCurrent(
  reward: Pick<LoyaltyReward, "active" | "starts_at" | "ends_at">,
  now = new Date(),
) {
  if (!reward.active) return false;
  if (reward.starts_at && new Date(reward.starts_at) > now) return false;
  if (reward.ends_at && new Date(reward.ends_at) < now) return false;
  return true;
}

/** Campanha vigente agora e com base suficiente para o bônus/multiplier. */
export function isCampaignCurrent(campaign: LoyaltyCampaign, baseAmount: number, now = new Date()) {
  if (!campaign.active || baseAmount < campaign.min_subtotal) return false;
  if (campaign.starts_at && new Date(campaign.starts_at) > now) return false;
  if (campaign.ends_at && new Date(campaign.ends_at) < now) return false;
  return true;
}

/** Validade de um lote confirmado: confirmação + N meses (regra do banco). */
export function pointsExpiryDate(
  confirmedAt: Date,
  settings: LoyaltySettings = DEFAULT_LOYALTY_SETTINGS,
) {
  const d = new Date(confirmedAt);
  d.setMonth(d.getMonth() + settings.expirationMonths);
  return d;
}

export function isLotExpired(
  tx: Pick<LoyaltyTx, "expires_at" | "confirmed_at" | "created_at">,
  now = new Date(),
  settings: LoyaltySettings = DEFAULT_LOYALTY_SETTINGS,
) {
  const expiry = tx.expires_at
    ? new Date(tx.expires_at)
    : pointsExpiryDate(new Date(tx.confirmed_at ?? tx.created_at), settings);
  return expiry <= now;
}

type Lot = { id: string; remaining: number; expiresAt: number };

/**
 * Saldo por lotes (FIFO), espelho do `loyalty_balance` do banco:
 * créditos confirmados viram lotes com validade; débitos consomem os
 * lotes que expiram antes (reversal prefere o lote original); reversão
 * de crédito já gasto vira `debt` que abate créditos futuros;
 * `available` nunca é negativo e `expired` é lote expirado não alocado.
 * Sem as alocações do banco é uma simulação fiel para exibição — o
 * saldo oficial vem de `my_loyalty_balance()`.
 */
export function summarize(
  txs: LoyaltyTx[],
  now = new Date(),
  settings: LoyaltySettings = DEFAULT_LOYALTY_SETTINGS,
) {
  const txTime = (t: LoyaltyTx) => {
    const time = new Date(t.confirmed_at ?? t.created_at).getTime();
    return Number.isNaN(time) ? now.getTime() : time;
  };
  const ordered = [...txs].sort((a, b) => txTime(a) - txTime(b) || a.id.localeCompare(b.id));
  const lots: Lot[] = [];
  const unallocatedDebits: { id: string; kind: LoyaltyKind; remaining: number }[] = [];
  let pending = 0;
  let earnedTotal = 0;
  let lifetimePoints = 0;

  const allocate = (amount: number, preferLotId?: string | null, onlyExpired = false) => {
    let remaining = amount;
    const sorted = [...lots].sort((a, b) => {
      if (preferLotId) {
        if (a.id === preferLotId) return -1;
        if (b.id === preferLotId) return 1;
      }
      return a.expiresAt - b.expiresAt;
    });
    for (const lot of sorted) {
      if (remaining <= 0) break;
      if (lot.remaining <= 0) continue;
      if (onlyExpired && lot.expiresAt > now.getTime()) continue;
      const take = Math.min(remaining, lot.remaining);
      lot.remaining -= take;
      remaining -= take;
    }
    return remaining;
  };

  for (const t of ordered) {
    if (t.status === "pending") {
      if (t.kind === "earn" || t.kind === "bonus") pending += t.points;
      continue;
    }
    if (t.status !== "confirmed") continue;
    if (t.kind === "earn") earnedTotal += t.points;
    if (t.kind === "earn" || t.kind === "bonus") lifetimePoints += t.points;
    if (t.kind === "reversal" && t.points < 0) {
      const original = txs.find((o) => o.id === t.reversal_of);
      if (original && (original.kind === "earn" || original.kind === "bonus"))
        lifetimePoints += t.points;
    }
    if (t.points > 0) {
      const expiresAt = t.expires_at
        ? new Date(t.expires_at).getTime()
        : pointsExpiryDate(new Date(txTime(t)), settings).getTime();
      lots.push({ id: t.id, remaining: t.points, expiresAt });
      // Crédito novo abate dívida antiga (reversal/adjust não alocados).
      for (const debit of unallocatedDebits) {
        if (debit.remaining <= 0) continue;
        debit.remaining = allocate(debit.remaining);
      }
    } else {
      const leftover = allocate(
        -t.points,
        t.kind === "reversal" ? t.reversal_of : null,
        t.kind === "expire",
      );
      if (leftover > 0) unallocatedDebits.push({ id: t.id, kind: t.kind, remaining: leftover });
    }
  }

  const liveRemaining = lots
    .filter((l) => l.expiresAt > now.getTime())
    .reduce((sum, l) => sum + l.remaining, 0);
  const expired = lots
    .filter((l) => l.expiresAt <= now.getTime())
    .reduce((sum, l) => sum + l.remaining, 0);
  const unallocated = unallocatedDebits.reduce((sum, d) => sum + d.remaining, 0);
  return {
    available: Math.max(0, liveRemaining - unallocated),
    pending,
    earnedTotal,
    expired,
    debt: Math.max(0, unallocated - liveRemaining),
    lifetimePoints: Math.max(0, lifetimePoints),
  };
}

/** Quanto do saldo poderia ser usado num pedido (resgate direto). */
export function maxRedeemable(
  balance: number,
  subtotal: number,
  settings: LoyaltySettings = DEFAULT_LOYALTY_SETTINGS,
) {
  if (!settings.redemptionEnabled || balance < settings.minRedeemPoints || !(subtotal > 0))
    return { points: 0, value: 0 };
  const capCents = redeemCapCents(Math.round(subtotal * 100), settings);
  const capPoints = Math.floor((capCents / 100) * settings.pointsPerRealRedeemed);
  const points = Math.min(balance, capPoints);
  return { points, value: pointsToBRL(points, settings) };
}

export function simulateOrder(
  subtotal: number,
  balance: number,
  settings: LoyaltySettings = DEFAULT_LOYALTY_SETTINGS,
) {
  const earn = pointsForOrder(subtotal, settings);
  return {
    earnPoints: earn,
    earnValue: pointsToBRL(earn, settings),
    redeem: maxRedeemable(balance, subtotal, settings),
    redemptionEnabled: settings.redemptionEnabled,
  };
}
