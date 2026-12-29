import { useState } from "react";
import { STORE_NAME } from "@/config/store";
import { Loading } from "@/components/Loading";
import { useQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import { Gift } from "lucide-react";
import { formatBRL } from "@/data/products";
import { LOYALTY } from "@/config/loyalty";
import { useCart } from "@/lib/cart";
import * as engagement from "@/lib/engagement";
import { fetchLoyalty, fetchLoyaltyBalance } from "@/lib/engagement";
import { KIND_LABEL, pointsToBRL, simulateOrder, summarize, type LoyaltyTx } from "@/lib/loyalty";

/**
 * Fase 32 (cliente) — programa de fidelidade.
 *
 * Contrato esperado de `engagement.fetchLoyaltyProgram()` (outra frente):
 * settings/tiers/rewards/campaigns ativos legíveis. Enquanto a função não
 * existir (ou a migration não estiver aplicada), o uso é defensivo: tipos
 * locais + normalização tolerante a snake_case/camelCase, e a tela cai para
 * as regras de `src/config/loyalty.ts` sem inventar benefício — nível,
 * recompensa e campanha só aparecem se vierem do servidor.
 */
export type LoyaltySettings = {
  enabled: boolean;
  redemptionEnabled: boolean;
  pointsPerReal: number;
  pointsPerRealRedeemed: number;
  minRedeemPoints: number;
  /** Fração do subtotal (0–1). */
  maxRedeemShareOfOrder: number;
  expirationMonths: number;
};
export type LoyaltyTier = {
  id: string;
  name: string;
  minPoints: number;
  description: string | null;
  benefits: string[];
  /** Multiplicador de ganho, só quando o servidor informar (>0). */
  earnMultiplier: number | null;
};
export type LoyaltyReward = {
  id: string;
  name: string;
  description: string | null;
  pointsCost: number;
  discountCents: number | null;
  discountPercent: number | null;
  kind: string | null;
  minSubtotalCents: number | null;
};
export type LoyaltyCampaign = {
  id: string;
  name: string;
  description: string | null;
  startsAt: string | null;
  endsAt: string | null;
  earnMultiplier: number | null;
  bonusPoints: number;
  minSubtotal: number;
};
export type LoyaltyProgram = {
  settings: LoyaltySettings;
  tiers: LoyaltyTier[];
  rewards: LoyaltyReward[];
  campaigns: LoyaltyCampaign[];
  /** Saldo/nível oficiais quando o servidor os devolver junto do programa. */
  balance: {
    available: number;
    pending: number;
    earnedTotal: number;
    expired: number;
    expiringPoints: number | null;
    expiringAt: string | null;
    lifetimePoints: number | null;
    debt: number | null;
  } | null;
  currentTierId: string | null;
};

type Row = Record<string, unknown>;
const row = (v: unknown): Row => (v && typeof v === "object" ? (v as Row) : {});
const rows = (v: unknown): Row[] => (Array.isArray(v) ? v.map(row) : []);
const num = (...vals: unknown[]): number | null => {
  for (const v of vals) {
    const n = typeof v === "string" ? Number(v) : (v as number);
    if (typeof n === "number" && Number.isFinite(n)) return n;
  }
  return null;
};
const str = (...vals: unknown[]): string | null => {
  for (const v of vals) if (typeof v === "string" && v.trim()) return v.trim();
  return null;
};
const bool = (...vals: unknown[]): boolean | null => {
  for (const v of vals) if (typeof v === "boolean") return v;
  return null;
};
const isActive = (r: Row) =>
  bool(r["active"], r["is_active"], r["enabled"]) !== false &&
  !["inactive", "disabled", "archived", "draft"].includes(String(r["status"] ?? "").toLowerCase());

/** Regras locais (config) — reserva enquanto o programa do servidor não vem. */
export const LOCAL_LOYALTY_SETTINGS: LoyaltySettings = {
  enabled: true,
  redemptionEnabled: LOYALTY.redemptionEnabled,
  pointsPerReal: LOYALTY.pointsPerReal,
  pointsPerRealRedeemed: LOYALTY.pointsPerRealRedeemed,
  minRedeemPoints: LOYALTY.minRedeemPoints,
  maxRedeemShareOfOrder: LOYALTY.maxRedeemShareOfOrder,
  expirationMonths: LOYALTY.expirationMonths,
};

export function normalizeLoyaltyProgram(raw: unknown): LoyaltyProgram | null {
  if (!raw || typeof raw !== "object") return null;
  const root = row(raw);
  const s = row(root["settings"] ?? root["program"] ?? root["config"] ?? root);
  const shareBps = num(s["max_redeem_share_bps"], s["maxRedeemShareBps"]);
  const sharePct = num(s["max_redeem_percent"], s["maxRedeemPercent"]);
  const share = num(
    s["max_redeem_share_of_order"],
    s["maxRedeemShareOfOrder"],
    s["max_redeem_share"],
    s["maxRedeemShare"],
  );
  const expDays = num(s["expiration_days"], s["expirationDays"]);
  const settings: LoyaltySettings = {
    enabled: bool(s["enabled"], s["active"], s["is_active"]) ?? true,
    redemptionEnabled:
      bool(s["redemption_enabled"], s["redemptionEnabled"], s["redeem_enabled"]) ??
      bool(s["enabled"], s["active"]) ??
      true,
    pointsPerReal:
      num(s["points_per_real"], s["pointsPerReal"], s["earn_points_per_real"]) ??
      LOCAL_LOYALTY_SETTINGS.pointsPerReal,
    pointsPerRealRedeemed:
      num(
        s["points_per_real_redeemed"],
        s["pointsPerRealRedeemed"],
        s["redeem_points_per_real"],
        s["points_per_brl_redeemed"],
      ) ?? LOCAL_LOYALTY_SETTINGS.pointsPerRealRedeemed,
    minRedeemPoints:
      num(s["min_redeem_points"], s["minRedeemPoints"], s["minimum_redeem_points"]) ??
      LOCAL_LOYALTY_SETTINGS.minRedeemPoints,
    maxRedeemShareOfOrder:
      shareBps != null
        ? shareBps / 10_000
        : sharePct != null
          ? sharePct / 100
          : share != null
            ? share > 1
              ? share / 100
              : share
            : LOCAL_LOYALTY_SETTINGS.maxRedeemShareOfOrder,
    expirationMonths:
      num(s["expiration_months"], s["expirationMonths"]) ??
      (expDays != null
        ? Math.max(1, Math.round(expDays / 30))
        : LOCAL_LOYALTY_SETTINGS.expirationMonths),
  };

  const tiers = rows(root["tiers"] ?? root["levels"])
    .filter(isActive)
    .map((t) => {
      const multBps = num(t["earn_multiplier_bps"], t["multiplier_bps"]);
      const benefitsRaw = t["benefits"];
      return {
        id: str(t["id"]) ?? str(t["name"], t["label"]) ?? "",
        name: str(t["name"], t["label"], t["title"]) ?? "Nível",
        minPoints: Math.max(
          0,
          num(
            t["min_lifetime_points"],
            t["min_points"],
            t["minPoints"],
            t["threshold_points"],
            t["points_required"],
          ) ?? 0,
        ),
        description: str(t["description"], t["benefit"], t["benefits_text"]),
        benefits: Array.isArray(benefitsRaw)
          ? benefitsRaw.filter((b): b is string => typeof b === "string" && !!b.trim())
          : [],
        earnMultiplier:
          num(t["earn_multiplier"], t["earnMultiplier"], t["multiplier"]) ??
          (multBps != null ? multBps / 10_000 : null),
      } satisfies LoyaltyTier;
    })
    .filter((t) => t.id)
    .sort((a, b) => a.minPoints - b.minPoints);

  const rewards = rows(root["rewards"])
    .filter(isActive)
    .map((r) => {
      // Contrato 0023: discount_type percent|fixed|free_shipping + value
      // (% no percent, R$ no fixed). Aliases antigos seguem aceitos.
      const kind = str(r["discount_type"], r["kind"], r["type"], r["reward_type"]);
      const value = num(r["value"]);
      return {
        id: str(r["id"]) ?? "",
        name: str(r["name"], r["label"], r["title"]) ?? "Recompensa",
        description: str(r["description"]),
        pointsCost: Math.max(
          0,
          num(r["points_cost"], r["pointsCost"], r["cost_points"], r["points"]) ?? 0,
        ),
        discountCents:
          num(r["discount_cents"], r["discountCents"], r["value_cents"], r["amount_cents"]) ??
          (kind === "fixed" && value != null ? Math.round(value * 100) : null),
        discountPercent:
          num(r["discount_percent"], r["discountPercent"], r["percent"]) ??
          (kind === "percent" ? value : null),
        kind,
        minSubtotalCents: num(r["min_subtotal_cents"], r["minSubtotalCents"]),
      };
    })
    .filter((r) => r.id && r.pointsCost > 0)
    .sort((a, b) => a.pointsCost - b.pointsCost);

  const campaigns = rows(root["campaigns"])
    .filter(isActive)
    .map((c) => {
      const multBps = num(c["earn_multiplier_bps"], c["multiplier_bps"]);
      return {
        id: str(c["id"]) ?? str(c["name"]) ?? "",
        name: str(c["name"], c["label"], c["title"]) ?? "Campanha",
        description: str(c["description"]),
        startsAt: str(c["starts_at"], c["startsAt"], c["start_at"]),
        endsAt: str(c["ends_at"], c["endsAt"], c["end_at"]),
        earnMultiplier:
          num(c["earn_multiplier"], c["earnMultiplier"], c["multiplier"]) ??
          (multBps != null ? multBps / 10_000 : null),
        bonusPoints: Math.max(0, num(c["bonus_points"], c["bonusPoints"]) ?? 0),
        minSubtotal: Math.max(0, num(c["min_subtotal"], c["minSubtotal"]) ?? 0),
      } satisfies LoyaltyCampaign;
    })
    .filter((c) => c.id);

  const b = row(root["balance"] ?? root["my_balance"]);
  const hasBalance = Object.keys(b).length > 0;
  const currentTier = row(root["current_tier"] ?? root["currentTier"] ?? root["tier"]);
  return {
    settings,
    tiers,
    rewards,
    campaigns,
    balance: hasBalance
      ? {
          available: num(b["available"], b["available_points"]) ?? 0,
          pending: num(b["pending"], b["pending_points"]) ?? 0,
          earnedTotal: num(b["earned_total"], b["earnedTotal"], b["lifetime_points"]) ?? 0,
          expired: num(b["expired"], b["expired_points"]) ?? 0,
          expiringPoints: num(b["expiring_points"], b["expiringPoints"], b["expiring_soon"]),
          expiringAt: str(b["expiring_at"], b["expiringAt"], b["next_expiration_at"]),
          lifetimePoints: num(b["lifetime_points"], b["lifetimePoints"]),
          debt: num(b["debt"]),
        }
      : null,
    currentTierId: str(root["current_tier_id"], root["currentTierId"], currentTier["id"]) ?? null,
  };
}

/**
 * Busca defensiva do programa: se `fetchLoyaltyProgram` ainda não existir em
 * engagement (frente em andamento) ou falhar (migration não aplicada),
 * devolve null — a UI usa as regras locais e não promete benefício algum.
 */
export async function fetchLoyaltyProgramDefensive(): Promise<LoyaltyProgram | null> {
  let fn: unknown;
  try {
    fn = (engagement as Row)["fetchLoyaltyProgram"];
  } catch {
    return null;
  }
  if (typeof fn !== "function") return null;
  try {
    return normalizeLoyaltyProgram(await (fn as () => Promise<unknown>)());
  } catch {
    return null;
  }
}

/** Nível ativo: o do servidor; sem ele, o maior limiar já atingido no acumulado. */
export function activeTier(
  program: LoyaltyProgram | null,
  earnedTotal: number,
): { current: LoyaltyTier | null; next: LoyaltyTier | null } {
  if (!program || program.tiers.length === 0) return { current: null, next: null };
  const byId = program.currentTierId
    ? (program.tiers.find((t) => t.id === program.currentTierId) ?? null)
    : null;
  const current =
    byId ?? [...program.tiers].reverse().find((t) => earnedTotal >= t.minPoints) ?? null;
  const next = current
    ? (program.tiers.find((t) => t.minPoints > current.minPoints) ?? null)
    : (program.tiers[0] ?? null);
  return { current, next };
}

/**
 * Pontos confirmados que expiram nos próximos `withinDays` dias, consumindo
 * os lotes mais antigos primeiro (mesma ordem do saldo oficial). Estimativa
 * a partir do histórico quando o servidor não informar o valor.
 */
export function expiringPoints(
  txs: LoyaltyTx[],
  expirationMonths: number,
  withinDays = 60,
  now = new Date(),
): { points: number; nextAt: Date | null } {
  const lots = txs
    .filter((t) => t.status === "confirmed" && t.kind === "earn" && t.points > 0)
    .map((t) => {
      const at = new Date(t.confirmed_at ?? t.created_at);
      const expires = new Date(at);
      expires.setMonth(expires.getMonth() + expirationMonths);
      return { points: t.points, expires };
    })
    .sort((a, b) => a.expires.getTime() - b.expires.getTime());
  let debits = txs
    .filter((t) => t.status === "confirmed" && t.points < 0)
    .reduce((acc, t) => acc - t.points, 0);
  const horizon = now.getTime() + withinDays * 86_400_000;
  let points = 0;
  let nextAt: Date | null = null;
  for (const lot of lots) {
    const consumed = Math.min(debits, lot.points);
    debits -= consumed;
    const remaining = lot.points - consumed;
    if (remaining <= 0 || lot.expires.getTime() <= now.getTime()) continue;
    if (!nextAt) nextAt = lot.expires;
    if (lot.expires.getTime() <= horizon) points += remaining;
  }
  return { points, nextAt };
}

/** Teto de resgate em pontos p/ um subtotal (estimativa; servidor confirma). */
export function maxRedeemPoints(settings: LoyaltySettings, balance: number, subtotal: number) {
  if (!(subtotal > 0) || balance < settings.minRedeemPoints) return 0;
  const capCents = Math.floor(subtotal * 100 * settings.maxRedeemShareOfOrder);
  const capPoints = Math.floor((capCents / 100) * settings.pointsPerRealRedeemed);
  return Math.max(0, Math.min(balance, capPoints));
}

export const pointsValueBRL = (settings: LoyaltySettings, points: number) =>
  settings.pointsPerRealRedeemed > 0
    ? Math.floor((Math.max(0, points) / settings.pointsPerRealRedeemed) * 100) / 100
    : 0;

/** Desconto estimado de uma recompensa (null = só o servidor sabe o valor). */
export function rewardEstimateBRL(
  reward: LoyaltyReward,
  subtotal: number,
  deliveryFee = 0,
): number | null {
  if (reward.kind === "free_shipping") return deliveryFee > 0 ? deliveryFee : null;
  if (reward.discountCents != null) return Math.min(subtotal, reward.discountCents / 100);
  if (reward.discountPercent != null)
    return Math.min(subtotal, Math.floor(subtotal * reward.discountPercent) / 100);
  return null;
}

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
  const { data: program } = useQuery({
    queryKey: ["loyalty-program", userId],
    queryFn: fetchLoyaltyProgramDefensive,
  });
  const settings = program?.settings ?? LOCAL_LOYALTY_SETTINGS;
  const s = program?.balance ?? serverBalance ?? summarize(data);
  const lifetime =
    program?.balance?.lifetimePoints ?? serverBalance?.lifetimePoints ?? s.earnedTotal;
  const debt = program?.balance?.debt ?? serverBalance?.debt ?? null;
  const { current: tier, next: nextTier } = activeTier(program ?? null, lifetime);
  const expiring =
    program?.balance?.expiringPoints != null
      ? {
          points: program.balance.expiringPoints,
          nextAt: program.balance.expiringAt ? new Date(program.balance.expiringAt) : null,
        }
      : expiringPoints(data, settings.expirationMonths);
  const simValue = amount ? Number(amount.replace(",", ".")) : cartSubtotal;
  const sim = simulateOrder(Number.isFinite(simValue) ? simValue : 0, s.available);
  const redeemCap = maxRedeemPoints(
    settings,
    s.available,
    Number.isFinite(simValue) ? simValue : 0,
  );
  const redemptionOn = !!program && settings.enabled && settings.redemptionEnabled;

  return (
    <section className="rounded-2xl border border-border bg-card p-6">
      <h2 className="flex items-center gap-2 font-bold text-foreground">
        <Gift className="size-5 text-primary" /> Pontos {STORE_NAME}
      </h2>
      <p className="mt-1 rounded-md bg-accent px-3 py-2 text-xs text-accent-foreground">
        Os pontos de cada pedido aparecem como "aguardando" e são creditados automaticamente quando
        a loja confirma o pedido. O saldo é calculado pela loja e não pode ser alterado pelo site.{" "}
        {redemptionOn
          ? "Você pode usar pontos e/ou uma recompensa no fechamento do pedido; o servidor confirma saldo e desconto final."
          : program && !settings.enabled
            ? "O programa de pontos está pausado pela loja no momento."
            : "O resgate como desconto ainda não está ativo nesta loja."}
      </p>

      <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat
          label="Saldo disponível"
          value={`${s.available} pts`}
          hint={`≈ ${formatBRL(pointsValueBRL(settings, s.available))} em desconto`}
        />
        <Stat
          label="Aguardando confirmação"
          value={`${s.pending} pts`}
          hint="Pedidos ainda não confirmados"
        />
        <Stat
          label="Expirando em até 60 dias"
          value={`${expiring.points} pts`}
          hint={
            expiring.nextAt
              ? `Próxima expiração em ${format(expiring.nextAt, "dd/MM/yyyy")}`
              : "Nenhuma expiração próxima"
          }
        />
        <Stat
          label="Total já acumulado"
          value={`${s.earnedTotal} pts`}
          hint={s.expired > 0 ? `${s.expired} pts já expiraram` : "Benefícios recebidos"}
        />
      </div>

      {debt != null && debt > 0 && (
        <p className="mt-3 text-xs text-destructive">
          Você tem {debt} pts a compensar de um pedido cancelado/estornado; os próximos pontos
          ganhos abatem esse valor antes de virarem saldo.
        </p>
      )}

      <div className="mt-5 rounded-xl border border-border p-4">
        <h3 className="text-sm font-semibold">Seu nível</h3>
        {!program || program.tiers.length === 0 ? (
          <p className="mt-1 text-sm text-muted-foreground">
            Nenhum nível configurado pela loja no momento — seus pontos valem pelas regras abaixo,
            sem benefício adicional prometido.
          </p>
        ) : tier ? (
          <>
            <p className="mt-1 text-sm">
              Nível ativo: <strong>{tier.name}</strong>
              {tier.earnMultiplier != null && tier.earnMultiplier !== 1
                ? ` · ganho de pontos ×${String(tier.earnMultiplier).replace(".", ",")}`
                : ""}
            </p>
            {tier.description && (
              <p className="mt-1 text-sm text-muted-foreground">{tier.description}</p>
            )}
            {tier.benefits.length > 0 && (
              <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm text-muted-foreground">
                {tier.benefits.map((b) => (
                  <li key={b}>{b}</li>
                ))}
              </ul>
            )}
            {nextTier && (
              <p className="mt-1 text-xs text-muted-foreground">
                Próximo nível: {nextTier.name} a partir de {nextTier.minPoints} pts acumulados
                {lifetime < nextTier.minPoints
                  ? ` (faltam ${nextTier.minPoints - lifetime} pts)`
                  : ""}
                .
              </p>
            )}
          </>
        ) : (
          <p className="mt-1 text-sm text-muted-foreground">
            Você ainda não atingiu o primeiro nível
            {nextTier
              ? ` (${nextTier.name}, a partir de ${nextTier.minPoints} pts acumulados)`
              : ""}
            .
          </p>
        )}
        {program && program.tiers.length > 0 && (
          <ul className="mt-2 flex flex-wrap gap-1.5 text-[11px]">
            {program.tiers.map((t) => (
              <li
                key={t.id}
                className={`rounded-full border px-2 py-0.5 ${tier?.id === t.id ? "border-primary bg-primary font-bold text-primary-foreground" : "border-border text-muted-foreground"}`}
              >
                {t.name} · {t.minPoints} pts
              </li>
            ))}
          </ul>
        )}
      </div>

      {program && program.campaigns.length > 0 && (
        <div className="mt-5">
          <h3 className="text-sm font-semibold">Campanhas ativas</h3>
          <ul className="mt-2 space-y-2 text-sm">
            {program.campaigns.map((c) => (
              <li key={c.id} className="rounded-xl border border-border p-3">
                <p className="font-medium">{c.name}</p>
                {c.description && <p className="text-muted-foreground">{c.description}</p>}
                <p className="text-xs text-muted-foreground">
                  {c.earnMultiplier != null && c.earnMultiplier !== 1
                    ? `Ganho de pontos ×${String(c.earnMultiplier).replace(".", ",")}. `
                    : ""}
                  {c.bonusPoints > 0 ? `Bônus de ${c.bonusPoints} pts por pedido confirmado. ` : ""}
                  {c.minSubtotal > 0 ? `Pedidos a partir de ${formatBRL(c.minSubtotal)}. ` : ""}
                  {c.endsAt ? `Até ${format(new Date(c.endsAt), "dd/MM/yyyy")}.` : ""}
                </p>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="mt-5">
        <h3 className="text-sm font-semibold">Recompensas</h3>
        {!program || program.rewards.length === 0 ? (
          <p className="mt-1 text-sm text-muted-foreground">
            Nenhuma recompensa disponível no momento.
          </p>
        ) : (
          <ul className="mt-2 grid gap-2 sm:grid-cols-2">
            {program.rewards.map((r) => {
              const estimate = rewardEstimateBRL(r, Math.max(cartSubtotal, 0));
              const affordable = s.available >= r.pointsCost;
              return (
                <li key={r.id} className="rounded-xl border border-border p-3 text-sm">
                  <p className="font-medium">{r.name}</p>
                  {r.description && <p className="text-muted-foreground">{r.description}</p>}
                  <p className="mt-1 text-xs text-muted-foreground">
                    Custa {r.pointsCost} pts
                    {estimate != null && cartSubtotal > 0
                      ? ` · desconto estimado de ${formatBRL(estimate)} no seu carrinho atual`
                      : r.discountCents != null
                        ? ` · desconto de ${formatBRL(r.discountCents / 100)}`
                        : r.discountPercent != null
                          ? ` · ${r.discountPercent}% de desconto`
                          : r.kind === "free_shipping"
                            ? " · frete grátis"
                            : " · valor confirmado pelo servidor no pedido"}
                    {r.minSubtotalCents != null
                      ? ` · pedido mínimo de ${formatBRL(r.minSubtotalCents / 100)} em produtos`
                      : ""}
                  </p>
                  <p
                    className={`mt-1 text-xs font-semibold ${affordable ? "text-primary" : "text-muted-foreground"}`}
                  >
                    {affordable
                      ? redemptionOn
                        ? "Você já pode escolher esta recompensa no fechamento do pedido."
                        : "Você tem pontos suficientes; o resgate abre quando a loja ativar."
                      : `Faltam ${r.pointsCost - s.available} pts.`}
                  </p>
                </li>
              );
            })}
          </ul>
        )}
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
            {redeemCap >= settings.minRedeemPoints
              ? `Com seu saldo, poderia abater até ${formatBRL(pointsValueBRL(settings, redeemCap))} (${redeemCap} pts, estimativa).`
              : `Resgate disponível a partir de ${settings.minRedeemPoints} pontos, limitado a ${Math.round(settings.maxRedeemShareOfOrder * 100)}% dos produtos.`}
            {!redemptionOn && " (Resgate ainda não ativo.)"}
          </li>
        </ul>
      </div>

      <div className="mt-5">
        <h3 className="text-sm font-semibold">Regras</h3>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-muted-foreground">
          <li>
            {settings.pointsPerReal} ponto(s) a cada R$ 1,00 em produtos (frete não conta), somente
            em pedidos confirmados.
          </li>
          <li>{settings.pointsPerRealRedeemed} pontos valem R$ 1,00 de desconto.</li>
          <li>
            Resgate mínimo de {settings.minRedeemPoints} pontos, limitado a{" "}
            {Math.round(settings.maxRedeemShareOfOrder * 100)}% do valor dos produtos. Pontos e
            recompensa podem ir juntos; o custo total em pontos é a soma dos dois.
          </li>
          <li>Os pontos valem por {settings.expirationMonths} meses.</li>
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
                  <p className="font-medium">
                    {KIND_LABEL[t.kind] ??
                      (
                        {
                          bonus: "Bônus de campanha",
                          reward: "Recompensa resgatada",
                          reversal: "Estorno de pontos",
                        } as Record<string, string>
                      )[t.kind] ??
                      "Movimentação"}
                  </p>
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
