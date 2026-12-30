import { PantryButton } from "@/components/PantryButton";
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Calendar } from "@/components/ui/calendar";
import { RECURRENCE } from "@/config/loyalty";
import { PantrySkeleton } from "@/components/Skeletons";
import { format } from "date-fns";
import { ptBR } from "date-fns/locale";
import { Check, History, Pause, Pencil, Play, Repeat, SkipForward, X } from "lucide-react";
import { toast } from "sonner";
import { formatBRL } from "@/data/products";
import { useCatalog, useDeliveryConfig, useEnsureProducts, useProductSearch } from "@/lib/catalog";
import { useCart } from "@/lib/cart";
import { fetchAddresses, type Address } from "@/lib/account";
import { supabase } from "@/integrations/supabase/client";
import * as engagement from "@/lib/engagement";
import {
  fetchSubscriptionEvents,
  fetchSubscriptions,
  type SubscriptionEvent,
  subscriptionErrorMessage,
  updateSubscription,
  type Subscription,
} from "@/lib/engagement";
import {
  EVENT_LABEL,
  STATUS_LABEL,
  isNextDateAllowed,
  recurrenceAvailability,
  fromISODate,
  nextStatus,
  rollForward,
  toISODate,
  type Frequency,
  type SubscriptionAction,
} from "@/lib/recurrence";
import {
  FREQUENCY_PRESETS,
  frequencyLabel,
  isPresetFrequency,
  validateFrequencyDays,
} from "@/components/RecurrenceDialog";

/**
 * Fase 32 (cliente) — recorrências editáveis e propostas de ocorrência.
 *
 * Contrato esperado de engagement (outra frente), uso defensivo enquanto não
 * existir: `fetchSubscriptionProposals()`, `confirmSubscriptionOccurrence(id)`
 * e `skipSubscriptionOccurrence(id)`; assinatura pode trazer `items[]`
 * (multi-item), `address_id` e `delivery_slot`, e `frequency_days` aceita
 * personalizada. Sem as funções, nenhuma proposta é inventada (seção some);
 * confirmar/pular sem contrato retorna erro honesto. Edições mandam só os
 * campos alterados (snake_case); item único legado continua valendo.
 */
export type SubscriptionItem = { productId: string; quantity: number };
export type SubscriptionView = Omit<Subscription, "frequency_days" | "items"> & {
  frequency_days: number;
  items: SubscriptionItem[];
  /** Contrato 0023: endereço é cep+delivery_address (sem address_id). */
  addressId: string | null;
  cep: string | null;
  deliveryAddress: string | null;
  fulfillmentType: "delivery" | "pickup";
  deliverySlot: string | null;
  name: string | null;
};

export const frequencyTypeFor = (days: number) =>
  days === 7 ? "weekly" : days === 15 ? "biweekly" : days === 30 ? "monthly" : "custom";

export const formatSubscriptionAddress = (a: Address) =>
  `${a.street}, ${a.number}${a.complement ? ` - ${a.complement}` : ""} · ${a.district} · ${a.city}/${a.state} · CEP ${a.cep.replace(/\D/g, "")}`;

type Row = Record<string, unknown>;
const row = (v: unknown): Row => (v && typeof v === "object" ? (v as Row) : {});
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

export function subscriptionItems(s: Subscription): SubscriptionItem[] {
  const raw = row(s)["items"];
  if (Array.isArray(raw) && raw.length > 0) {
    const items = raw
      .map((i) => {
        const r = row(i);
        return {
          productId: str(r["product_id"], r["productId"], r["id"]) ?? "",
          quantity: Math.max(1, Math.floor(num(r["quantity"], r["qty"]) ?? 1)),
        };
      })
      .filter((i) => i.productId);
    if (items.length > 0) return items;
  }
  return s.product_id ? [{ productId: s.product_id, quantity: s.quantity }] : [];
}

export function subscriptionView(s: Subscription): SubscriptionView {
  const r = row(s);
  return {
    ...s,
    frequency_days: num(r["interval_days"], r["frequency_days"]) ?? s.frequency_days,
    items: subscriptionItems(s),
    addressId: str(r["address_id"], r["addressId"]),
    cep: str(r["cep"]),
    deliveryAddress: str(r["delivery_address"], r["deliveryAddress"]),
    fulfillmentType: r["fulfillment_type"] === "pickup" ? "pickup" : "delivery",
    deliverySlot: str(r["delivery_slot"], r["deliverySlot"], r["slot_id"]),
    name: str(r["name"]),
  };
}

export const PROBLEM_LABEL: Record<string, string> = {
  product_not_found: "Produto fora do catálogo",
  product_inactive: "Produto indisponível na loja",
  variant_unavailable: "Variação indisponível",
  weight_missing: "Produto por peso sem configuração de peso",
  stock_unknown: "Estoque a confirmar com a loja",
  out_of_stock: "Estoque insuficiente no momento",
  no_items: "Recorrência sem itens",
  occurrence_overdue: "Data da proposta já passou",
  delivery_address_missing: "Endereço/horário de entrega não definidos na recorrência",
  delivery_zone_unavailable: "CEP fora da área de entrega",
  delivery_slot_unavailable: "Faixa de horário indisponível",
  delivery_slot_weekday: "Faixa não opera neste dia da semana",
  delivery_closure: "Loja fechada nesta data",
  delivery_slot_full: "Faixa de horário lotada nesta data",
  delivery_slot_lead_time: "Prazo mínimo da faixa já passou",
};
export const problemLabel = (code: string) => PROBLEM_LABEL[code] ?? code;

export type ProposalItem = {
  productId: string;
  variantId: string | null;
  name: string | null;
  quantity: number;
  /** Preço atual informado pelo servidor (centavos), quando vier. */
  unitPriceCents: number | null;
  available: boolean;
  problem: string | null;
};
export type SubscriptionProposal = {
  id: string;
  subscriptionId: string | null;
  date: string | null;
  deliverySlot: string | null;
  items: ProposalItem[];
  problems: string[];
  totalCents: number | null;
};

export function normalizeProposal(raw: unknown): SubscriptionProposal | null {
  const r = row(raw);
  const id = str(r["id"], r["occurrence_id"], r["proposal_id"]);
  if (!id) return null;
  const itemsRaw = Array.isArray(r["items"])
    ? r["items"]
    : Array.isArray(r["items_snapshot"])
      ? r["items_snapshot"]
      : [];
  const items: ProposalItem[] = itemsRaw.map((i) => {
    const it = row(i);
    const status = String(it["status"] ?? "").toLowerCase();
    const codes = Array.isArray(it["problems"])
      ? it["problems"].filter((c): c is string => typeof c === "string")
      : [];
    const problem =
      str(it["problem"], it["reason"], it["issue"], it["message"]) ??
      (codes.length > 0 ? codes.map(problemLabel).join("; ") : null);
    const available =
      it["available"] !== false &&
      it["is_available"] !== false &&
      !["unavailable", "out_of_stock", "missing", "inactive"].includes(status) &&
      !problem;
    return {
      productId: str(it["product_id"], it["productId"], it["id"]) ?? "",
      variantId: str(it["variant_id"], it["variantId"]),
      name: str(it["product_name"], it["name"], it["title"]),
      quantity: Math.max(1, Math.floor(num(it["quantity"], it["qty"]) ?? 1)),
      unitPriceCents: num(
        it["unit_price_cents"],
        it["current_price_cents"],
        it["price_cents"],
        it["unitPriceCents"],
      ),
      available,
      problem,
    };
  });
  const problemsRaw = Array.isArray(r["problems"]) ? r["problems"] : [];
  const problems = problemsRaw.flatMap((p) => {
    if (typeof p === "string") return [problemLabel(p)];
    const pr = row(p);
    const code = str(pr["code"]);
    if (code === "item_problem") return []; // já detalhado por item
    const label =
      str(pr["message"], pr["problem"], pr["reason"]) ?? (code ? problemLabel(code) : null);
    return label ? [label] : [];
  });
  for (const i of items)
    if (!i.available && i.problem && !problems.includes(i.problem)) problems.push(i.problem);
  return {
    id,
    subscriptionId: str(r["subscription_id"], r["subscriptionId"]),
    date: str(r["occurrence_date"], r["scheduled_date"], r["next_date"], r["date"]),
    deliverySlot: str(r["delivery_slot"], r["deliverySlot"], r["slot_id"]),
    items,
    problems,
    totalCents: num(r["total_cents"], r["estimated_total_cents"], r["totalCents"]),
  };
}

const engagementFn = (name: string) => {
  try {
    const fn = (engagement as Row)[name];
    return typeof fn === "function" ? (fn as (...args: unknown[]) => Promise<unknown>) : null;
  } catch {
    return null;
  }
};

/** null = contrato ainda não existe (seção oculta, nada inventado). */
export async function fetchProposalsDefensive(): Promise<SubscriptionProposal[] | null> {
  const fn = engagementFn("fetchSubscriptionProposals");
  if (!fn) return null;
  const raw = await fn();
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(row(raw)["proposals"])
      ? (row(raw)["proposals"] as unknown[])
      : [];
  return list
    .filter((raw) => {
      const status = str(row(raw)["status"]);
      return !status || status === "proposed" || status === "awaiting_confirmation";
    })
    .map(normalizeProposal)
    .filter((p): p is SubscriptionProposal => !!p);
}

async function proposalAction(
  name: "confirmSubscriptionOccurrence" | "skipSubscriptionOccurrence",
  id: string,
): Promise<Row> {
  const fn = engagementFn(name);
  if (!fn) throw new Error("proposals_unavailable");
  const result = row(await fn(id));
  if (result["ok"] === false) {
    const code = str(result["error"]) ?? "occurrence_closed";
    throw new Error(
      code === "occurrence_expired"
        ? "Esta proposta venceu e não pode mais ser confirmada."
        : code === "occurrence_confirmed"
          ? "Esta proposta já foi confirmada."
          : "Esta proposta já foi encerrada (pulada ou cancelada).",
    );
  }
  return result;
}

/**
 * Itens moram em subscription_items (RLS do dono); updateSubscription não os
 * cobre. Diff por produto: remove os que saíram, ajusta qtd, insere novos —
 * sem apagar tudo (falha no meio não zera a recorrência).
 */
async function syncSubscriptionItems(id: string, items: SubscriptionItem[]) {
  const { data: existing, error } = await supabase
    .from("subscription_items")
    .select("id, product_id, quantity")
    .eq("subscription_id", id);
  if (error) throw error;
  const current = (existing ?? []) as { id: string; product_id: string; quantity: number }[];
  const wanted = new Map(items.map((i) => [i.productId, i.quantity]));
  for (const rowItem of current) {
    if (!wanted.has(rowItem.product_id)) {
      const { error: delError } = await supabase
        .from("subscription_items")
        .delete()
        .eq("id", rowItem.id);
      if (delError) throw delError;
    } else if (wanted.get(rowItem.product_id) !== rowItem.quantity) {
      const { error: updError } = await supabase
        .from("subscription_items")
        .update({ quantity: wanted.get(rowItem.product_id)! })
        .eq("id", rowItem.id);
      if (updError) throw updError;
    }
  }
  const fresh = items.filter((i) => !current.some((c) => c.product_id === i.productId));
  if (fresh.length > 0) {
    const { error: insError } = await supabase
      .from("subscription_items")
      .insert(
        fresh.map((i) => ({ subscription_id: id, product_id: i.productId, quantity: i.quantity })),
      );
    if (insError) throw insError;
  }
}

const addressLabel = (a: Address) =>
  `${a.label}${a.is_default ? " (principal)" : ""} — ${a.street}, ${a.number} · ${a.district}`;

export function Subscriptions({ userId }: { userId: string }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const cart = useCart();
  const { byId } = useCatalog();
  const cfg = useDeliveryConfig();
  const {
    data = [],
    isLoading,
    isError,
  } = useQuery({ queryKey: ["subscriptions", userId], queryFn: fetchSubscriptions });
  const { data: events = [] } = useQuery({
    queryKey: ["subscription-events", userId],
    queryFn: fetchSubscriptionEvents,
  });
  const { data: addresses = [] } = useQuery({
    queryKey: ["addresses", userId],
    queryFn: fetchAddresses,
  });
  const proposalsQuery = useQuery({
    queryKey: ["subscription-proposals", userId],
    queryFn: fetchProposalsDefensive,
  });
  const proposals = proposalsQuery.data ?? null;
  const [editing, setEditing] = useState<string | null>(null);
  const [historyOf, setHistoryOf] = useState<string | null>(null);
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["subscriptions", userId] });
    qc.invalidateQueries({ queryKey: ["subscription-events", userId] });
    qc.invalidateQueries({ queryKey: ["subscription-proposals", userId] });
  };

  const act = useMutation({
    mutationFn: async ({ s, action }: { s: SubscriptionView; action: SubscriptionAction }) => {
      const status = nextStatus(s.status, action);
      if (!status) throw new Error("Ação indisponível");
      const patch: Row = { status };
      if (action === "resume")
        patch["next_date"] = toISODate(
          rollForward(fromISODate(s.next_date), s.frequency_days as Frequency),
        );
      await updateSubscription(s.id, patch as Parameters<typeof updateSubscription>[1]);
    },
    onSuccess: (_, { action }) => {
      toast.success(
        {
          pause: "Recorrência pausada.",
          resume: "Recorrência retomada.",
          cancel: "Recorrência cancelada.",
        }[action],
      );
      refresh();
    },
    onError: (e) => toast.error(subscriptionErrorMessage(e as { message?: string })),
  });

  const confirmProposal = useMutation({
    mutationFn: async (p: SubscriptionProposal) => {
      const result = await proposalAction("confirmSubscriptionOccurrence", p.id);
      // RPC devolve só itens sem problema em `items`; snapshot completo em
      // `items_snapshot`. Preferimos a resposta do servidor quando vier.
      const confirmed = normalizeProposal({ ...result, id: p.id });
      const sourceItems = confirmed && confirmed.items.length > 0 ? confirmed.items : p.items;
      const added: string[] = [];
      const skipped: string[] = [];
      for (const item of sourceItems) {
        const product = byId(item.productId);
        const available = item.available && !!product && recurrenceAvailability(product) === "ok";
        if (available && product) {
          const addedQty = cart.add(product, {
            qty: item.quantity,
            ...(item.variantId ? { variantId: item.variantId } : {}),
            silent: true,
          });
          if (addedQty > 0) added.push(product.name);
          else skipped.push(item.name ?? product.name);
        } else {
          skipped.push(item.name ?? product?.name ?? "Produto indisponível");
        }
      }
      for (const item of p.items)
        if (!sourceItems.some((i) => i.productId === item.productId) && item.problem)
          skipped.push(item.name ?? "Produto indisponível");
      return { added, skipped };
    },
    onSuccess: ({ added, skipped }) => {
      refresh();
      if (added.length === 0) {
        toast.error(
          "Proposta confirmada, mas nenhum item está disponível agora — nada foi adicionado ao carrinho.",
        );
        return;
      }
      toast.success(
        skipped.length > 0
          ? `Itens disponíveis no carrinho. Ficaram de fora: ${skipped.join(", ")}.`
          : "Itens da recorrência no carrinho. Confira e finalize o pedido.",
      );
      navigate({ to: "/carrinho" });
    },
    onError: (e) =>
      toast.error(
        (e as Error)?.message === "proposals_unavailable"
          ? "Confirmação de proposta ainda não está ativa nesta loja."
          : (e as Error)?.message?.startsWith("Esta proposta")
            ? (e as Error).message
            : subscriptionErrorMessage(e as { message?: string }),
      ),
  });

  const skipProposal = useMutation({
    mutationFn: (p: SubscriptionProposal) => proposalAction("skipSubscriptionOccurrence", p.id),
    onSuccess: () => {
      toast.success("Ocorrência pulada. A recorrência continua nas próximas datas.");
      refresh();
    },
    onError: (e) =>
      toast.error(
        (e as Error)?.message === "proposals_unavailable"
          ? "Pular ocorrência ainda não está ativo nesta loja."
          : (e as Error)?.message?.startsWith("Esta proposta")
            ? (e as Error).message
            : subscriptionErrorMessage(e as { message?: string }),
      ),
  });

  const views = data.map(subscriptionView);
  const open = views.filter((s) => s.status !== "cancelled");
  const closed = views.filter((s) => s.status === "cancelled");
  const slotLabel = (id: string | null) =>
    id ? (cfg.slots.find((s) => s.id === id)?.label ?? id) : null;

  return (
    <section className="rounded-2xl border border-border bg-card p-6">
      <h2 className="flex items-center gap-2 font-bold text-foreground">
        <Repeat className="size-5 text-primary" /> Minhas recorrências
      </h2>
      <p className="mt-1 text-xs text-muted-foreground">
        Recorrências são pedidos de compra programada. Ainda não há envio nem cobrança automática:
        quando uma ocorrência chega, você confirma os itens, eles vão para o carrinho e o pedido só
        nasce no fechamento.
      </p>

      {proposalsQuery.isError ? (
        <p className="mt-4 text-sm text-destructive">
          Não foi possível carregar as propostas de entrega agora.
        </p>
      ) : proposals && proposals.length > 0 ? (
        <div className="mt-4 space-y-3">
          <h3 className="text-sm font-semibold">Próximas entregas para confirmar</h3>
          {proposals.map((p) => {
            const lines = p.items.map((item) => {
              const product = byId(item.productId);
              const catalogPrice = product?.price ?? null;
              const unitPrice =
                item.unitPriceCents != null ? item.unitPriceCents / 100 : catalogPrice;
              const available =
                item.available && !!product && recurrenceAvailability(product) === "ok";
              return { item, product, unitPrice, available };
            });
            const currentTotal = lines
              .filter((l) => l.available && l.unitPrice != null)
              .reduce((acc, l) => acc + l.unitPrice! * l.item.quantity, 0);
            const busy = confirmProposal.isPending || skipProposal.isPending;
            return (
              <article
                key={p.id}
                className="rounded-xl border border-primary/50 bg-accent p-4 text-sm"
              >
                <p className="font-semibold text-accent-foreground">
                  Entrega proposta
                  {p.date
                    ? ` para ${format(fromISODate(p.date.slice(0, 10)), "dd/MM/yyyy (EEE)", { locale: ptBR })}`
                    : ""}
                  {slotLabel(p.deliverySlot) ? `, das ${slotLabel(p.deliverySlot)}` : ""}
                </p>
                <ul className="mt-2 space-y-1">
                  {lines.map(({ item, product, unitPrice, available }, i) => (
                    <li
                      key={`${item.productId}-${i}`}
                      className="flex flex-wrap justify-between gap-2"
                    >
                      <span className={available ? "" : "text-destructive"}>
                        {item.quantity}x {item.name ?? product?.name ?? "Produto fora do catálogo"}
                        {!available &&
                          ` — ${item.problem ?? (product ? "esgotado no momento" : "indisponível na loja")}`}
                      </span>
                      <span className="text-muted-foreground">
                        {unitPrice != null
                          ? `${formatBRL(unitPrice)} cada · ${formatBRL(unitPrice * item.quantity)}`
                          : "preço a confirmar"}
                      </span>
                    </li>
                  ))}
                </ul>
                {p.problems.length > 0 && (
                  <ul className="mt-2 list-disc space-y-0.5 pl-5 text-xs font-medium text-destructive">
                    {p.problems.map((problem) => (
                      <li key={problem}>{problem}</li>
                    ))}
                  </ul>
                )}
                <p className="mt-2 text-xs text-muted-foreground">
                  Preço atual dos itens disponíveis: <strong>{formatBRL(currentTotal)}</strong>
                  {p.totalCents != null
                    ? ` · total estimado pelo servidor: ${formatBRL(p.totalCents / 100)}`
                    : ""}
                  . Frete e descontos são calculados no fechamento; nada é cobrado agora.
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => confirmProposal.mutate(p)}
                    className="inline-flex min-h-11 items-center gap-1 rounded-lg bg-primary px-4 text-xs font-semibold text-primary-foreground disabled:opacity-60"
                  >
                    <Check className="size-3.5" /> Confirmar e ir ao carrinho
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => skipProposal.mutate(p)}
                    className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-input bg-background px-4 text-xs font-semibold disabled:opacity-60"
                  >
                    <SkipForward className="size-3.5" /> Pular esta entrega
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      ) : null}

      {isLoading ? (
        <div className="mt-4">
          <PantrySkeleton count={3} />
        </div>
      ) : isError ? (
        <p className="mt-4 text-sm text-destructive">
          Não foi possível carregar suas recorrências.
        </p>
      ) : open.length === 0 ? (
        <p className="mt-4 text-sm text-muted-foreground">
          Nenhuma recorrência ativa. Use "Comprar sempre" no card de um produto para criar.
        </p>
      ) : (
        <ul className="mt-4 space-y-3">
          {open.map((s) => {
            const lines = s.items.map((item) => ({ item, product: byId(item.productId) }));
            const estimate = lines.reduce(
              (acc, { item, product }) => acc + (product ? product.price * item.quantity : 0),
              0,
            );
            const address =
              addresses.find((a) => a.id === s.addressId) ??
              addresses.find((a) => s.cep && a.cep.replace(/\D/g, "") === s.cep.replace(/\D/g, ""));
            return (
              <li key={s.id} className="rounded-xl border border-border p-4 text-sm">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex gap-3">
                    <span
                      className="grid size-10 place-items-center rounded-lg bg-muted text-xl"
                      aria-hidden
                    >
                      {lines[0]?.product?.emoji ?? "📦"}
                    </span>
                    <div>
                      <ul className="font-semibold text-foreground">
                        {lines.map(({ item, product }) => (
                          <li key={item.productId}>
                            {item.quantity}x {product?.name ?? "Produto fora do catálogo"}
                            {recurrenceAvailability(product) !== "ok" && (
                              <span className="block text-xs font-semibold text-destructive">
                                {recurrenceAvailability(product) === "out_of_stock"
                                  ? "Esgotado no momento."
                                  : "Indisponível na loja."}
                              </span>
                            )}
                          </li>
                        ))}
                      </ul>
                      <p className="text-muted-foreground">
                        {frequencyLabel(s.frequency_days)} · próxima em{" "}
                        {format(fromISODate(s.next_date), "dd/MM/yyyy (EEE)", { locale: ptBR })}
                        {slotLabel(s.deliverySlot) ? `, das ${slotLabel(s.deliverySlot)}` : ""}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {s.fulfillmentType === "pickup"
                          ? "Retirada na loja."
                          : s.deliveryAddress
                            ? `Entrega: ${s.deliveryAddress}`
                            : address
                              ? `Entrega: ${addressLabel(address)}`
                              : "Endereço de entrega ainda não definido — edite para escolher endereço e horário."}
                      </p>
                      {estimate > 0 && (
                        <p className="text-xs text-muted-foreground">
                          Estimativa com o preço de hoje: {formatBRL(estimate)}
                        </p>
                      )}
                    </div>
                  </div>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${s.status === "active" ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"}`}
                  >
                    {STATUS_LABEL[s.status]}
                  </span>
                </div>
                <div className="mt-3 flex flex-wrap gap-2">
                  {lines.length === 1 && lines[0]?.product && (
                    <PantryButton
                      productId={lines[0].product.id}
                      qty={lines[0].item.quantity}
                      source="subscription"
                      className="rounded-lg border border-input px-3 py-1.5 font-semibold"
                    />
                  )}
                  {s.status === "active" ? (
                    <button
                      onClick={() => act.mutate({ s, action: "pause" })}
                      disabled={act.isPending}
                      className="inline-flex items-center gap-1 rounded-lg border border-input px-3 py-1.5 text-xs font-semibold hover:bg-accent"
                    >
                      <Pause className="size-3.5" /> Pausar
                    </button>
                  ) : (
                    <button
                      onClick={() => act.mutate({ s, action: "resume" })}
                      disabled={act.isPending}
                      className="inline-flex items-center gap-1 rounded-lg border border-input px-3 py-1.5 text-xs font-semibold hover:bg-accent"
                    >
                      <Play className="size-3.5" /> Retomar
                    </button>
                  )}
                  <button
                    onClick={() => setEditing(editing === s.id ? null : s.id)}
                    className="inline-flex items-center gap-1 rounded-lg border border-input px-3 py-1.5 text-xs font-semibold hover:bg-accent"
                  >
                    <Pencil className="size-3.5" /> Editar
                  </button>
                  <button
                    onClick={() => setHistoryOf(historyOf === s.id ? null : s.id)}
                    aria-expanded={historyOf === s.id}
                    className="inline-flex items-center gap-1 rounded-lg border border-input px-3 py-1.5 text-xs font-semibold hover:bg-accent"
                  >
                    <History className="size-3.5" /> Histórico
                  </button>
                  <button
                    onClick={() => {
                      if (window.confirm("Cancelar esta recorrência? Não é possível desfazer."))
                        act.mutate({ s, action: "cancel" });
                    }}
                    disabled={act.isPending}
                    className="inline-flex items-center gap-1 rounded-lg border border-input px-3 py-1.5 text-xs font-semibold text-destructive hover:bg-accent"
                  >
                    <X className="size-3.5" /> Cancelar
                  </button>
                </div>
                {editing === s.id && (
                  <EditSubscription
                    s={s}
                    addresses={addresses}
                    onDone={() => {
                      setEditing(null);
                      refresh();
                    }}
                  />
                )}
                {historyOf === s.id && (
                  <EventList events={events.filter((e) => e.subscription_id === s.id)} />
                )}
              </li>
            );
          })}
        </ul>
      )}
      {closed.length > 0 && (
        <details className="mt-4 text-sm">
          <summary className="cursor-pointer text-muted-foreground">
            Canceladas ({closed.length})
          </summary>
          <ul className="mt-2 space-y-1 text-muted-foreground">
            {closed.map((s) => (
              <li key={s.id}>
                {s.items
                  .map((i) => `${i.quantity}x ${byId(i.productId)?.name ?? "Produto"}`)
                  .join(", ")}{" "}
                · {frequencyLabel(s.frequency_days)}
                <EventList events={events.filter((e) => e.subscription_id === s.id)} />
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function EventList({ events }: { events: SubscriptionEvent[] }) {
  if (events.length === 0)
    return <p className="mt-2 text-xs text-muted-foreground">Sem histórico registrado.</p>;
  return (
    <ul className="mt-2 space-y-1 border-l-2 border-border pl-3 text-xs text-muted-foreground">
      {events.map((e) => {
        const d = row(e.details);
        const parts = [
          d["quantity"] != null && `quantidade ${String(d["quantity"])}`,
          d["frequency_days"] != null && frequencyLabel(Number(d["frequency_days"])).toLowerCase(),
          typeof d["next_date"] === "string" &&
            `próxima em ${format(fromISODate(d["next_date"]), "dd/MM/yyyy")}`,
          typeof d["delivery_slot"] === "string" && `horário ${d["delivery_slot"]}`,
        ].filter(Boolean);
        return (
          <li key={e.id}>
            {format(new Date(e.created_at), "dd/MM/yyyy HH:mm")} · {EVENT_LABEL[e.event] ?? e.event}
            {parts.length > 0 && ` (${parts.join(", ")})`}
          </li>
        );
      })}
    </ul>
  );
}

function EditSubscription({
  s,
  addresses,
  onDone,
}: {
  s: SubscriptionView;
  addresses: Address[];
  onDone: () => void;
}) {
  const { products, byId } = useCatalog();
  const cfg = useDeliveryConfig();
  const [items, setItems] = useState<SubscriptionItem[]>(s.items);
  const [addId, setAddId] = useState("");
  const [custom, setCustom] = useState(!isPresetFrequency(s.frequency_days));
  const [frequency, setFrequency] = useState<number>(s.frequency_days);
  const [customDays, setCustomDays] = useState(String(s.frequency_days));
  const [date, setDate] = useState<Date | undefined>(fromISODate(s.next_date));
  const [fulfillment, setFulfillment] = useState<"delivery" | "pickup">(s.fulfillmentType);
  const initialAddress =
    addresses.find((a) => a.id === s.addressId) ??
    addresses.find((a) => s.cep && a.cep.replace(/\D/g, "") === s.cep.replace(/\D/g, ""));
  const [addressId, setAddressId] = useState(initialAddress?.id ?? "");
  const [slotId, setSlotId] = useState(s.deliverySlot ?? "");
  const chosenAddress = addresses.find((a) => a.id === addressId) ?? null;
  // Entrega exige CEP+endereço+faixa no banco (0023); retirada zera os três.
  const fulfillmentError =
    fulfillment === "delivery" && (!chosenAddress || !slotId)
      ? "Para entrega, escolha um endereço salvo e uma faixa de horário (ou mude para retirada)."
      : null;

  const effectiveFrequency = custom ? Number(customDays) : frequency;
  const frequencyError = validateFrequencyDays(effectiveFrequency);
  const dateChanged = !!date && toISODate(date) !== s.next_date;
  // Data atual pode já ter passado numa pausada; só exige válida se mudou/ativa.
  const dateError =
    dateChanged || s.status === "active"
      ? !date || !isNextDateAllowed(date)
        ? `Escolha uma data entre amanhã e ${RECURRENCE.maxDaysAhead} dias.`
        : null
      : null;
  const itemsError =
    items.length === 0
      ? "Mantenha pelo menos um item."
      : items.some((i) => i.quantity < 1 || i.quantity > RECURRENCE.maxQuantity)
        ? `Quantidade entre 1 e ${RECURRENCE.maxQuantity} por item.`
        : null;
  useEnsureProducts(items.map((i) => i.productId));
  const [addSearch, setAddSearch] = useState("");
  const searched = useProductSearch(addSearch, 20);
  const addable = (addSearch.trim().length >= 2 ? searched : products).filter(
    (p) => !items.some((i) => i.productId === p.id),
  );

  const save = useMutation({
    mutationFn: async () => {
      const patch: Row = {};
      const itemsChanged = JSON.stringify(items) !== JSON.stringify(s.items);
      if (itemsChanged) {
        // product_id legado é imutável no banco; só a quantidade acompanha.
        patch["quantity"] = items[0]!.quantity;
      }
      if (effectiveFrequency !== s.frequency_days) {
        patch["frequency_days"] = effectiveFrequency;
        patch["interval_days"] = effectiveFrequency;
        patch["frequency_type"] = frequencyTypeFor(effectiveFrequency);
      }
      if (dateChanged && date) patch["next_date"] = toISODate(date);
      const nextCep =
        fulfillment === "delivery" ? (chosenAddress?.cep.replace(/\D/g, "") ?? null) : null;
      const nextAddress =
        fulfillment === "delivery" && chosenAddress
          ? formatSubscriptionAddress(chosenAddress)
          : null;
      const nextSlot = fulfillment === "delivery" ? slotId || null : null;
      if (fulfillment !== s.fulfillmentType) patch["fulfillment_type"] = fulfillment;
      if (nextCep !== s.cep) patch["cep"] = nextCep;
      if (nextAddress !== s.deliveryAddress) patch["delivery_address"] = nextAddress;
      if (nextSlot !== s.deliverySlot) patch["delivery_slot"] = nextSlot;
      if (Object.keys(patch).length > 0)
        await updateSubscription(s.id, patch as Parameters<typeof updateSubscription>[1]);
      if (itemsChanged) await syncSubscriptionItems(s.id, items);
    },
    onSuccess: () => {
      toast.success("Recorrência atualizada.");
      onDone();
    },
    onError: (e) => toast.error(subscriptionErrorMessage(e as { message?: string })),
  });
  const invalid = !!(frequencyError || dateError || itemsError || fulfillmentError);

  return (
    <div className="mt-3 space-y-4 rounded-lg border border-border bg-muted p-3">
      <div>
        <p className="text-xs font-medium">Itens da recorrência</p>
        <ul className="mt-1 space-y-2">
          {items.map((item) => {
            const p = byId(item.productId);
            return (
              <li key={item.productId} className="flex flex-wrap items-center gap-2">
                <span className="min-w-40 flex-1">
                  {p?.name ?? "Produto fora do catálogo"}
                  {p && (
                    <span className="block text-[11px] text-muted-foreground">
                      {formatBRL(p.price)}/{p.unit} hoje
                    </span>
                  )}
                </span>
                <button
                  type="button"
                  aria-label={`Diminuir ${p?.name ?? "item"}`}
                  onClick={() =>
                    setItems((cur) =>
                      cur.map((i) =>
                        i.productId === item.productId
                          ? { ...i, quantity: Math.max(1, i.quantity - 1) }
                          : i,
                      ),
                    )
                  }
                  className="size-8 rounded-md border border-input bg-background"
                >
                  −
                </button>
                <span className="w-8 text-center font-semibold">{item.quantity}</span>
                <button
                  type="button"
                  aria-label={`Aumentar ${p?.name ?? "item"}`}
                  onClick={() =>
                    setItems((cur) =>
                      cur.map((i) =>
                        i.productId === item.productId
                          ? { ...i, quantity: Math.min(RECURRENCE.maxQuantity, i.quantity + 1) }
                          : i,
                      ),
                    )
                  }
                  className="size-8 rounded-md border border-input bg-background"
                >
                  +
                </button>
                <button
                  type="button"
                  disabled={items.length <= 1}
                  onClick={() =>
                    setItems((cur) => cur.filter((i) => i.productId !== item.productId))
                  }
                  className="text-xs font-semibold text-destructive disabled:opacity-40"
                >
                  Remover
                </button>
              </li>
            );
          })}
        </ul>
        {itemsError && <p className="mt-1 text-xs text-destructive">{itemsError}</p>}
        <div className="mt-2 flex flex-wrap gap-2">
          <label className="sr-only" htmlFor="busca-recorrencia">
            Buscar produto para adicionar
          </label>
          <input
            id="busca-recorrencia"
            type="search"
            value={addSearch}
            onChange={(e) => setAddSearch(e.target.value)}
            placeholder="Buscar produto…"
            className="h-10 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs"
          />
          <select
            aria-label="Adicionar produto à recorrência"
            value={addId}
            onChange={(e) => setAddId(e.target.value)}
            className="h-10 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs"
          >
            <option value="">Adicionar outro produto…</option>
            {addable.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} — {formatBRL(p.price)}/{p.unit}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={!addId}
            onClick={() => {
              setItems((cur) => [...cur, { productId: addId, quantity: 1 }]);
              setAddId("");
            }}
            className="h-10 rounded-md border border-input bg-background px-3 text-xs font-semibold disabled:opacity-50"
          >
            Adicionar
          </button>
        </div>
      </div>

      <fieldset>
        <legend className="text-xs font-medium">Frequência</legend>
        <div className="mt-1 grid grid-cols-2 gap-2 sm:grid-cols-4">
          {FREQUENCY_PRESETS.map((p) => (
            <button
              key={p.days}
              type="button"
              aria-pressed={!custom && frequency === p.days}
              onClick={() => {
                setCustom(false);
                setFrequency(p.days);
              }}
              className={`rounded-lg border px-2 py-1.5 text-xs font-semibold ${!custom && frequency === p.days ? "border-primary bg-primary text-primary-foreground" : "border-input bg-background hover:border-primary"}`}
            >
              {p.label}
              <span className="block font-normal opacity-80">{p.hint}</span>
            </button>
          ))}
          <button
            type="button"
            aria-pressed={custom}
            onClick={() => setCustom(true)}
            className={`rounded-lg border px-2 py-1.5 text-xs font-semibold ${custom ? "border-primary bg-primary text-primary-foreground" : "border-input bg-background hover:border-primary"}`}
          >
            Personalizada
            <span className="block font-normal opacity-80">você escolhe os dias</span>
          </button>
        </div>
        {custom && (
          <label className="mt-2 block text-xs font-medium">
            Repetir a cada quantos dias?
            <input
              inputMode="numeric"
              value={customDays}
              onChange={(e) => setCustomDays(e.target.value.replace(/\D/g, "").slice(0, 3))}
              aria-invalid={!!frequencyError || undefined}
              className="mt-1 h-10 w-32 rounded-md border border-input bg-background px-3 text-sm outline-none focus:border-primary"
            />
          </label>
        )}
        {frequencyError && <p className="mt-1 text-xs text-destructive">{frequencyError}</p>}
      </fieldset>

      <fieldset>
        <legend className="text-xs font-medium">Como você recebe</legend>
        <div className="mt-1 grid grid-cols-2 gap-2">
          {(
            [
              { id: "delivery", label: "Entrega no endereço" },
              { id: "pickup", label: "Retirada na loja" },
            ] as const
          ).map((o) => (
            <button
              key={o.id}
              type="button"
              aria-pressed={fulfillment === o.id}
              onClick={() => setFulfillment(o.id)}
              className={`rounded-lg border px-2 py-2 text-xs font-semibold ${fulfillment === o.id ? "border-primary bg-primary text-primary-foreground" : "border-input bg-background hover:border-primary"}`}
            >
              {o.label}
            </button>
          ))}
        </div>
      </fieldset>
      {fulfillment === "delivery" ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor={`sub-address-${s.id}`} className="block text-xs font-medium">
              Endereço de entrega
            </label>
            <select
              id={`sub-address-${s.id}`}
              value={addressId}
              onChange={(e) => setAddressId(e.target.value)}
              className="mt-1 h-11 w-full rounded-md border border-input bg-background px-2 text-xs"
            >
              <option value="">Escolha um endereço salvo</option>
              {addresses.map((a) => (
                <option key={a.id} value={a.id}>
                  {addressLabel(a)}
                </option>
              ))}
            </select>
            {addresses.length === 0 && (
              <p className="mt-1 text-[11px] text-muted-foreground">
                Nenhum endereço salvo na conta ainda — cadastre em Minha conta ou use retirada.
              </p>
            )}
          </div>
          <div>
            <label htmlFor={`sub-slot-${s.id}`} className="block text-xs font-medium">
              Faixa de horário da entrega
            </label>
            <select
              id={`sub-slot-${s.id}`}
              value={slotId}
              onChange={(e) => setSlotId(e.target.value)}
              className="mt-1 h-11 w-full rounded-md border border-input bg-background px-2 text-xs"
            >
              <option value="">Escolha uma faixa</option>
              {cfg.slots.map((slot) => (
                <option key={slot.id} value={slot.id}>
                  {slot.label}
                </option>
              ))}
            </select>
          </div>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          Retirada na loja: sem endereço nem faixa de entrega; a loja confirma o dia com você.
        </p>
      )}
      {fulfillmentError && <p className="text-xs text-destructive">{fulfillmentError}</p>}

      <div>
        <p className="text-xs font-medium">Próxima compra</p>
        <Calendar
          mode="single"
          selected={date}
          onSelect={setDate}
          locale={ptBR}
          disabled={(d) => !isNextDateAllowed(d)}
          className="mt-1 rounded-lg border border-border bg-background"
        />
        {dateError && <p className="text-xs text-destructive">{dateError}</p>}
      </div>
      <div className="flex gap-2">
        <button
          type="button"
          disabled={invalid || save.isPending}
          onClick={() => save.mutate()}
          className="h-9 rounded-lg bg-primary px-4 text-xs font-semibold text-primary-foreground disabled:opacity-60"
        >
          {save.isPending ? "Salvando..." : "Salvar alterações"}
        </button>
        <button
          type="button"
          onClick={onDone}
          className="h-9 rounded-lg border border-input px-4 text-xs font-semibold"
        >
          Fechar
        </button>
      </div>
    </div>
  );
}
