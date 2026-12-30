import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import {
  AlertTriangle,
  Archive,
  ArrowDown,
  ArrowUp,
  BellOff,
  CalendarClock,
  ChefHat,
  Clock,
  Download,
  Heart,
  ListPlus,
  Minus,
  Package,
  Pencil,
  Plus,
  Repeat,
  RotateCcw,
  Search,
  ShoppingCart,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { STORE_NAME } from "@/config/store";
import { seoHead } from "@/lib/seo";
import { Footer } from "@/components/Footer";
import { Header } from "@/components/Header";
import { ProductImage } from "@/components/ProductImage";
import { routeError } from "@/components/RouteError";
import { PantrySkeleton } from "@/components/Skeletons";
import { Switch } from "@/components/ui/switch";
import { formatBRL, isAvailable, type Product } from "@/data/products";
import { recipes } from "@/data/recipes";
import { useCart } from "@/lib/cart";
import { useCatalog, useEnsureProducts, useProductSearch } from "@/lib/catalog";
import { fetchSubscriptions } from "@/lib/engagement";
import { useFavoritesLists } from "@/lib/lists";
import { compareWithCatalog, type RepurchaseLine } from "@/lib/orders";
import { usePantry, usePantryOrders } from "@/lib/pantry";
import {
  DEFAULT_PANTRY_PREFERENCES,
  derivePantryAlerts,
  estimatePantryItem,
  LOW_STOCK_ALERT,
  PANTRY_CATEGORIES,
  PANTRY_CATEGORY_LABEL,
  PANTRY_UNITS,
  recipeCompatibility,
  replenishmentSuggestions,
  runningOut,
  type PantryAlert,
  type PantryCategory,
  type PantryEntry,
  type PantryEntryInput,
  type PantryEvent,
  type PantryOrder,
  type PantryPreferences,
  type PantrySource,
} from "@/lib/pantry-core";
import { FREQUENCY_LABEL, STATUS_LABEL } from "@/lib/recurrence";

export const Route = createFileRoute("/minha-despensa")({
  head: () =>
    seoHead({
      title: `Minha Despensa | ${STORE_NAME}`,
      description: `Controle o que você tem em casa e reponha sem esquecer nada na loja ${STORE_NAME}.`,
      noindex: true,
    }),
  component: DespensaPage,
  errorComponent: routeError("despensa", "a Minha Despensa"),
});

/**
 * Fase 31 — Minha Despensa completa.
 *
 * Contrato assumido do hook expandido (`src/lib/pantry.ts`): entries/events/
 * preferences + has/addMany/setQty/remove(entry)/saveItem(partial)/
 * applyChange(entry, kind, amount, note?)/importDeliveredOrder(orderId)/
 * setPreferences(patch)/exportData()/deleteAll(). Em applyChange, kind é
 * "consume" | "adjust" | "restock" e, em "adjust", `amount` é a quantidade
 * real final informada. Pedidos trazem status/deliveredAt além dos itens.
 *
 * Regras puras vêm de `pantry-core.ts`. A UI nunca inventa validade nem
 * previsão: estimativa só aparece quando o core projeta (status
 * "estimated"), sempre rotulada ao lado da quantidade real informada.
 * Não há campo de "recomendações" nas preferências do core, então esse
 * liga/desliga fica neste aparelho (localStorage).
 */
type PantryApi = {
  entries: PantryEntry[];
  events: PantryEvent[];
  preferences: PantryPreferences;
  loading: boolean;
  signedIn: boolean;
  has: (productId: string) => boolean;
  addMany: (items: { productId: string; qty?: number }[], source: PantrySource) => void;
  setQty: (entry: PantryEntry, qty: number) => void;
  remove: (entry: PantryEntry) => void;
  saveItem: (partial: PantryEntryInput) => Promise<unknown> | unknown;
  applyChange: (
    entry: PantryEntry,
    kind: "consume" | "adjust" | "restock",
    amount: number,
    note?: string,
  ) => Promise<unknown> | unknown;
  importDeliveredOrder: (orderId: string) => Promise<unknown> | unknown;
  setPreferences: (patch: Partial<PantryPreferences>) => Promise<unknown> | unknown;
  exportData: () => Promise<unknown> | unknown;
  deleteAll: () => Promise<unknown> | unknown;
};

type Order = PantryOrder & { status?: string | null; deliveredAt?: string | null };
type ChangeKind = "consume" | "adjust" | "restock";

const SOURCE_LABEL: Record<PantrySource, string> = {
  catalog: "Catálogo",
  order: "Pedido entregue",
  recipe: "Receita",
  subscription: "Recorrência",
  manual: "Manual",
  favorite: "Favorito",
  list: "Lista de compras",
};

const EVENT_LABEL: Record<PantryEvent["kind"], string> = {
  added: "Adicionado",
  consumed: "Consumo",
  adjusted: "Ajuste",
  restocked: "Reposição",
  order_imported: "Importação de pedido",
  archived: "Arquivado",
  restored: "Restaurado",
  discarded: "Descartado",
};

const ORDER_STATUS_LABEL: Record<string, string> = {
  delivered: "Entregue",
  cancelled: "Cancelado",
  pending: "Pendente",
  confirmed: "Confirmado",
  preparing: "Em preparo",
  picking: "Em separação",
  checked: "Conferido",
  ready: "Pronto",
  out_for_delivery: "Saiu para entrega",
  awaiting_pickup: "Aguardando retirada",
};

const SUGGESTION_REASON: Record<string, string> = {
  empty: "acabou",
  below_minimum: "no mínimo ou abaixo",
  running_out: "projeção de consumo indica que está acabando",
  expired: "validade informada vencida",
};

const RECOMMENDATIONS_KEY = "mercado-matos-pantry-recommendations";

function fmtDate(v: string | null | undefined): string | null {
  if (!v) return null;
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T12:00:00` : v);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString("pt-BR");
}

function daysUntil(v: string | null | undefined): number | null {
  if (!v) return null;
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T12:00:00` : v);
  if (Number.isNaN(d.getTime())) return null;
  const today = new Date();
  today.setHours(12, 0, 0, 0);
  return Math.round((d.getTime() - today.getTime()) / 86_400_000);
}

const fmtQty = (n: number) =>
  Number.isInteger(n) ? String(n) : n.toLocaleString("pt-BR", { maximumFractionDigits: 3 });

const entryKey = (e: PantryEntry) => e.clientKey;

// ------------------------------------------------------------- formulário

type FormState = {
  entry: PantryEntry | null;
  manualName: string;
  nameSnapshot: string;
  qty: string;
  unit: string;
  category: PantryCategory;
  minQty: string;
  acquiredOn: string;
  openedOn: string;
  expiresOn: string;
  consumptionFrequencyDays: string;
  notes: string;
};

const emptyForm = (category: PantryCategory): FormState => ({
  entry: null,
  manualName: "",
  nameSnapshot: "",
  qty: "1",
  unit: "un",
  category,
  minQty: "",
  acquiredOn: "",
  openedOn: "",
  expiresOn: "",
  consumptionFrequencyDays: "",
  notes: "",
});

const formFromEntry = (e: PantryEntry): FormState => ({
  entry: e,
  manualName: e.manualName ?? "",
  nameSnapshot: e.nameSnapshot ?? "",
  qty: String(e.qty),
  unit: e.unit,
  category: e.category,
  minQty: e.minQty == null ? "" : String(e.minQty),
  acquiredOn: e.acquiredOn ?? "",
  openedOn: e.openedOn ?? "",
  expiresOn: e.expiresOn ?? "",
  consumptionFrequencyDays:
    e.consumptionFrequencyDays == null ? "" : String(e.consumptionFrequencyDays),
  notes: e.notes ?? "",
});

// ---------------------------------------------------------------- página

function DespensaPage() {
  const { add, setDrawerOpen } = useCart();
  const { byId, products } = useCatalog();
  const pantry = usePantry() as unknown as PantryApi;
  const ordersQuery = usePantryOrders();
  const favoritesApi = useFavoritesLists();

  const [review, setReview] = useState<{ title: string; lines: RepurchaseLine[] } | null>(null);
  const [categoryFilter, setCategoryFilter] = useState<PantryCategory | "all">("all");
  const [search, setSearch] = useState("");
  const [onlyAttention, setOnlyAttention] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [form, setForm] = useState<FormState | null>(null);
  const [catalogSearch, setCatalogSearch] = useState("");
  const [changeFor, setChangeFor] = useState<string | null>(null);
  const [changeKind, setChangeKind] = useState<ChangeKind>("consume");
  const [changeAmount, setChangeAmount] = useState("1");
  const [changeNote, setChangeNote] = useState("");
  const [cartReport, setCartReport] = useState<{ added: string[]; skipped: string[] } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showAllEvents, setShowAllEvents] = useState(false);
  const [recommendations, setRecommendations] = useState(true);

  useEffect(() => {
    try {
      setRecommendations(localStorage.getItem(RECOMMENDATIONS_KEY) !== "off");
    } catch {
      /* sem storage: mantém ligado */
    }
  }, []);

  const toggleRecommendations = (v: boolean) => {
    setRecommendations(v);
    try {
      localStorage.setItem(RECOMMENDATIONS_KEY, v ? "on" : "off");
    } catch {
      /* ignora */
    }
  };

  const entries = useMemo(() => pantry.entries ?? [], [pantry.entries]);
  useEnsureProducts([
    ...entries.map((e) => e.productId),
    ...(favoritesApi.favorites ?? []).map((f) => f.productId),
    ...(ordersQuery.data ?? []).flatMap((o) => o.items.map((i) => i.productId)),
  ]);
  const events = useMemo(
    () => [...(pantry.events ?? [])].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)),
    [pantry.events],
  );
  const prefs: PantryPreferences = { ...DEFAULT_PANTRY_PREFERENCES, ...pantry.preferences };
  const orders = (ordersQuery.data ?? []) as Order[];
  const active = entries.filter((e) => !e.archivedAt);
  const archived = entries.filter((e) => e.archivedAt);

  const nameOf = (e: PantryEntry) =>
    (e.productId ? byId(e.productId)?.name : undefined) ??
    e.manualName ??
    e.nameSnapshot ??
    "Produto fora do catálogo";

  const estimates = useMemo(
    () => new Map(active.map((e) => [entryKey(e), estimatePantryItem(e, events)])),
    [active, events],
  );

  const belowMin = active.filter((e) => e.minQty != null && e.qty <= e.minQty);
  const zeroQty = active.filter((e) => e.qty <= 0);
  const expired = active.filter((e) => (daysUntil(e.expiresOn) ?? 1) < 0);
  const expiring = active.filter((e) => {
    const d = daysUntil(e.expiresOn);
    return d != null && d >= 0 && d <= prefs.expiryWarningDays;
  });
  const projected = [...estimates.values()].filter((e) => e.status === "estimated");
  const lastInformed = active
    .map((e) => e.informedAt)
    .filter((v): v is string => !!v)
    .sort()
    .at(-1);

  const coreAlerts = useMemo(
    () => derivePantryAlerts(entries, events, prefs),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [entries, events, JSON.stringify(prefs)],
  );

  const alertText = (a: PantryAlert): string => {
    const entry = active.find((e) => e.clientKey === a.clientKey);
    const unit = entry?.unit ?? "un";
    switch (a.kind) {
      case "expired":
        return `${a.name}: validade informada vencida em ${fmtDate(a.expiresOn)}. Confira antes de consumir.`;
      case "expiring":
        return `${a.name}: validade informada vence em ${fmtDate(a.expiresOn)} (${a.daysToExpiry} dia(s)).`;
      case "below_minimum":
        return `${a.name}: ${fmtQty(a.estimatedQty ?? a.qty)} ${unit} (real informada: ${fmtQty(a.qty)}), no mínimo que você definiu (${fmtQty(a.minQty ?? 0)} ${unit}).`;
      case "running_out":
        return `${a.name} pode acabar em ~${Math.max(0, Math.round(a.daysRemaining ?? 0))} dia(s) pela projeção de consumo${a.runsOutOn ? ` (até ~${fmtDate(a.runsOutOn)})` : ""}.`;
      case "repurchase":
        return `${a.name}: acabou (quantidade informada zerada). Hora de recomprar?`;
    }
  };

  const extraAlerts = useMemo(() => {
    if (!prefs.alertsEnabled) return [];
    const alerted = new Set(coreAlerts.map((a) => a.productId).filter(Boolean));
    const running = prefs.lowStockAlerts
      ? runningOut(orders)
          .filter((r) => byId(r.productId) && !alerted.has(r.productId))
          .map((r) => ({
            key: `running-${r.productId}`,
            productId: r.productId as string | null,
            text: `${r.name} pode estar acabando — você costuma comprar a cada ${r.avgDays} dias e a última foi há ${r.daysSince}.`,
          }))
      : [];
    const lowStore = active
      .map((e) => (e.productId ? byId(e.productId) : undefined))
      .filter(
        (p): p is Product => !!p && p.stock != null && p.stock > 0 && p.stock <= LOW_STOCK_ALERT,
      )
      .map((p) => ({
        key: `store-${p.id}`,
        productId: p.id as string | null,
        text: `${p.name}: restam só ${p.stock} na loja.`,
      }));
    return [...running, ...lowStore];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coreAlerts, orders, prefs.alertsEnabled, prefs.lowStockAlerts, entries]);

  const suggestions = useMemo(
    () => (recommendations ? replenishmentSuggestions(entries, events, prefs) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [entries, events, JSON.stringify(prefs), recommendations],
  );

  const recipeMatches = useMemo(() => {
    if (!recommendations || !active.length) return [];
    return recipes
      .map((recipe) => ({ recipe, compat: recipeCompatibility(entries, recipe) }))
      .filter((m) => m.compat.have + m.compat.low > 0)
      .sort((a, b) => b.compat.score - a.compat.score)
      .slice(0, 6);
  }, [entries, active.length, recommendations]);

  const subscriptions = useQuery({
    queryKey: ["pantry-subscriptions"],
    queryFn: fetchSubscriptions,
    enabled: pantry.signedIn,
  });

  // ------------------------------------------------------------ ações

  const run = async (id: string, fn: () => Promise<unknown> | unknown, ok?: string) => {
    setBusy(id);
    try {
      await fn();
      if (ok) toast.success(ok);
      return true;
    } catch {
      toast.error("Não foi possível concluir. Tente novamente.");
      return false;
    } finally {
      setBusy(null);
    }
  };

  const toggleSelected = (key: string) =>
    setSelected((cur) => {
      const next = new Set(cur);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  /** Carrinho: só disponíveis entram; o resto volta em relatório nomeado. */
  const addToCartReport = (list: { name: string; productId: string | null; qty: number }[]) => {
    const added: string[] = [];
    const skipped: string[] = [];
    for (const item of list) {
      if (!item.productId) {
        skipped.push(`${item.name} — item manual, sem produto na loja`);
        continue;
      }
      const p = byId(item.productId);
      if (!p) skipped.push(`${item.name} — fora do catálogo`);
      else if (!isAvailable(p)) skipped.push(`${item.name} — esgotado no momento`);
      else {
        if (add(p, { qty: Math.max(1, Math.min(99, Math.ceil(item.qty))), silent: true }) > 0)
          added.push(item.name);
        else skipped.push(`${item.name} — limite do carrinho/estoque`);
      }
    }
    setCartReport({ added, skipped });
    if (added.length)
      toast.success(`${added.length} produto(s) adicionados ao carrinho.`, {
        action: { label: "Ver carrinho", onClick: () => setDrawerOpen(true) },
      });
    else toast.error("Nenhum item selecionado está disponível na loja.");
  };

  const generateReplenishmentList = () =>
    run(
      "list",
      () =>
        favoritesApi.createListFrom(
          `Reposição da despensa — ${new Date().toLocaleDateString("pt-BR")}`,
          suggestions.map((s) => ({
            productId: s.productId,
            manualName: s.productId ? null : (s.manualName ?? s.name),
            quantity: s.suggestedQty,
            note: `Despensa: ${SUGGESTION_REASON[s.reason] ?? s.reason}`,
          })),
        ),
      "Lista de reposição criada. Veja em Minhas listas.",
    );

  const saveForm = () => {
    if (!form) return;
    const editing = form.entry;
    const manualName = form.manualName.trim();
    if (!editing?.productId && !manualName) {
      toast.error("Dê um nome para o item manual.");
      return;
    }
    const parse = (v: string) => Number(v.replace(",", "."));
    const qty = parse(form.qty);
    if (!Number.isFinite(qty) || qty < 0) {
      toast.error("Informe uma quantidade válida (0 ou mais).");
      return;
    }
    const minQty = form.minQty.trim() ? parse(form.minQty) : null;
    if (minQty != null && (!Number.isFinite(minQty) || minQty <= 0)) {
      toast.error("Quantidade mínima deve ser maior que zero (ou deixe vazio).");
      return;
    }
    const frequency = form.consumptionFrequencyDays.trim()
      ? parse(form.consumptionFrequencyDays)
      : null;
    if (frequency != null && (!Number.isFinite(frequency) || frequency < 1)) {
      toast.error("Frequência: você consome 1 unidade a cada quantos dias? (mínimo 1, ou vazio)");
      return;
    }
    if (form.expiresOn && form.acquiredOn && form.expiresOn < form.acquiredOn) {
      toast.error("A validade informada é anterior à data de aquisição. Confira as datas.");
      return;
    }
    void run(
      "save-item",
      () =>
        pantry.saveItem({
          ...(editing
            ? { clientKey: editing.clientKey, ...(editing.id ? { id: editing.id } : {}) }
            : {}),
          productId: editing?.productId ?? null,
          manualName: editing?.productId ? null : manualName,
          nameSnapshot: form.nameSnapshot.trim() || editing?.nameSnapshot || manualName || null,
          qty,
          unit: form.unit.trim() || "un",
          category: form.category,
          minQty,
          acquiredOn: form.acquiredOn || null,
          openedOn: form.openedOn || null,
          expiresOn: form.expiresOn || null,
          consumptionFrequencyDays: frequency,
          notes: form.notes.trim() || null,
          source: editing?.source ?? "manual",
          informedAt: new Date().toISOString(),
        }),
      editing ? "Item atualizado." : "Item salvo na despensa.",
    ).then((ok) => ok && setForm(null));
  };

  const applyChange = (entry: PantryEntry) => {
    const amount = Number(changeAmount.replace(",", "."));
    if (!Number.isFinite(amount) || amount < 0 || (changeKind !== "adjust" && amount === 0)) {
      toast.error("Informe uma quantidade maior que zero.");
      return;
    }
    void run(
      `change-${entryKey(entry)}`,
      () => pantry.applyChange(entry, changeKind, amount, changeNote.trim() || undefined),
      changeKind === "consume"
        ? "Consumo registrado."
        : changeKind === "restock"
          ? "Reposição registrada."
          : "Quantidade ajustada.",
    ).then((ok) => {
      if (ok) {
        setChangeFor(null);
        setChangeNote("");
      }
    });
  };

  const exportJson = () =>
    run(
      "export",
      async () => {
        const data =
          (await pantry.exportData()) ??
          ({
            exportedAt: new Date().toISOString(),
            entries,
            events,
            preferences: prefs,
          } as unknown);
        const blob = new Blob([typeof data === "string" ? data : JSON.stringify(data, null, 2)], {
          type: "application/json",
        });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `minha-despensa-${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        URL.revokeObjectURL(url);
      },
      "Arquivo JSON gerado.",
    );

  // ------------------------------------------------- recompra (preservada)

  const startReview = (title: string, items: PantryOrder["items"]) =>
    setReview({ title, lines: compareWithCatalog(items, byId) });

  const pantryReview = () => {
    const catalogEntries = active.filter((e) => e.productId);
    const manual = active.length - catalogEntries.length;
    if (manual > 0)
      toast.info(`${manual} item(ns) manual(is) não entram na recompra: não são produtos da loja.`);
    startReview(
      "Itens da despensa",
      catalogEntries.map((e) => {
        const p = byId(e.productId!);
        return {
          productId: e.productId!,
          name: p?.name ?? e.nameSnapshot ?? "Produto fora do catálogo",
          price: p?.price ?? 0,
          qty: Math.max(1, Math.ceil(e.qty)),
        };
      }),
    );
  };

  const confirmReview = () => {
    if (!review) return;
    let n = 0;
    const skipped: string[] = [];
    for (const l of review.lines) {
      const p = byId(l.item.productId);
      if (!p || l.status === "unavailable" || !isAvailable(p)) {
        skipped.push(l.item.name);
        continue;
      }
      if (add(p, { qty: l.item.qty, silent: true }) > 0) n++;
      else skipped.push(l.item.name);
    }
    setReview(null);
    setCartReport({ added: [], skipped });
    if (n > 0)
      toast.success(`${n} produto(s) adicionados ao carrinho.`, {
        action: { label: "Ver carrinho", onClick: () => setDrawerOpen(true) },
      });
    else toast.error("Nenhum item da recompra pôde ser adicionado agora.");
  };

  const setReviewQty = (id: string, qty: number) =>
    setReview(
      (r) =>
        r && {
          ...r,
          lines: r.lines.map((l) =>
            l.item.productId === id
              ? { ...l, item: { ...l.item, qty: Math.max(1, Math.min(99, qty)) } }
              : l,
          ),
        },
    );

  // ------------------------------------------------------------- filtros

  const attentionKeys = new Set([...belowMin, ...expired, ...expiring, ...zeroQty].map(entryKey));
  const visible = active.filter((e) => {
    if (categoryFilter !== "all" && e.category !== categoryFilter) return false;
    if (onlyAttention && !attentionKeys.has(entryKey(e))) return false;
    if (search && !nameOf(e).toLowerCase().includes(search.toLowerCase())) return false;
    return true;
  });
  const grouped = PANTRY_CATEGORIES.map((category) => ({
    category,
    items: visible.filter((e) => e.category === category),
  })).filter((g) => g.items.length);

  const catalogResults = useProductSearch(catalogSearch, 8);
  const favoritesNotInPantry = favoritesApi.favorites.filter((f) => !pantry.has(f.productId));
  const lastOrder = orders[0];

  const box = "mt-6 rounded-xl border border-border bg-card p-5";
  const primaryBtn =
    "inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary-dark disabled:opacity-50";
  const outlineBtn =
    "inline-flex items-center gap-1 rounded-lg border border-input px-3 py-1.5 text-xs font-semibold hover:bg-accent disabled:opacity-50";
  const input =
    "w-full rounded-lg border border-input bg-background px-3 py-2 text-sm outline-none focus:border-primary";
  const label = "block text-xs font-semibold text-muted-foreground";

  const prefSwitch = (
    text: string,
    checked: boolean,
    patch: (v: boolean) => Partial<PantryPreferences>,
    aria: string,
  ) => (
    <label className="flex items-center justify-between gap-3 text-sm">
      {text}
      <Switch
        checked={checked}
        onCheckedChange={(v) => void run(`pref-${aria}`, () => pantry.setPreferences(patch(v)))}
        aria-label={aria}
      />
    </label>
  );

  const daysInput = (
    text: string,
    value: number,
    patch: (v: number) => Partial<PantryPreferences>,
    aria: string,
  ) => (
    <label className="flex items-center justify-between gap-3 text-sm">
      {text}
      <span className="inline-flex items-center gap-1">
        <input
          type="number"
          min={0}
          max={90}
          className="w-16 rounded border border-input bg-background px-2 py-1 text-sm"
          defaultValue={value}
          key={value}
          aria-label={aria}
          onBlur={(e) => {
            const v = Math.max(0, Math.min(90, Number(e.target.value) || 0));
            if (v !== value) void run(`pref-${aria}`, () => pantry.setPreferences(patch(v)));
          }}
        />
        dias
      </span>
    </label>
  );

  const renderForm = () =>
    form && (
      <form
        className="mt-4 grid gap-3 rounded-lg border border-primary/40 p-4 sm:grid-cols-2"
        onSubmit={(ev) => {
          ev.preventDefault();
          saveForm();
        }}
      >
        <h3 className="font-semibold sm:col-span-2">
          {form.entry ? `Editar — ${nameOf(form.entry)}` : "Adicionar item manual"}
        </h3>
        {!form.entry?.productId && (
          <div>
            <label className={label} htmlFor="pantry-manual-name">
              Nome do item *
            </label>
            <input
              id="pantry-manual-name"
              className={input}
              value={form.manualName}
              onChange={(e) => setForm({ ...form, manualName: e.target.value })}
              placeholder="Ex.: arroz da feira"
              required
            />
          </div>
        )}
        <div>
          <label className={label} htmlFor="pantry-snapshot">
            Nome guardado (referência)
          </label>
          <input
            id="pantry-snapshot"
            className={input}
            value={form.nameSnapshot}
            onChange={(e) => setForm({ ...form, nameSnapshot: e.target.value })}
            placeholder="Como você chama esse item"
          />
        </div>
        <div>
          <label className={label} htmlFor="pantry-qty">
            Quantidade real em casa *
          </label>
          <input
            id="pantry-qty"
            className={input}
            inputMode="decimal"
            value={form.qty}
            onChange={(e) => setForm({ ...form, qty: e.target.value })}
            required
          />
        </div>
        <div>
          <label className={label} htmlFor="pantry-unit">
            Unidade
          </label>
          <input
            id="pantry-unit"
            className={input}
            list="pantry-units"
            value={form.unit}
            onChange={(e) => setForm({ ...form, unit: e.target.value })}
          />
          <datalist id="pantry-units">
            {PANTRY_UNITS.map((u) => (
              <option key={u} value={u} />
            ))}
          </datalist>
        </div>
        <div>
          <label className={label} htmlFor="pantry-category">
            Categoria
          </label>
          <select
            id="pantry-category"
            className={input}
            value={form.category}
            onChange={(e) => setForm({ ...form, category: e.target.value as PantryCategory })}
          >
            {PANTRY_CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {PANTRY_CATEGORY_LABEL[c]}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className={label} htmlFor="pantry-min">
            Quantidade mínima (alerta)
          </label>
          <input
            id="pantry-min"
            className={input}
            inputMode="decimal"
            value={form.minQty}
            onChange={(e) => setForm({ ...form, minQty: e.target.value })}
            placeholder="Vazio = sem alerta de mínimo"
          />
        </div>
        <div>
          <label className={label} htmlFor="pantry-acquired">
            Adquirido em
          </label>
          <input
            id="pantry-acquired"
            type="date"
            className={input}
            value={form.acquiredOn}
            onChange={(e) => setForm({ ...form, acquiredOn: e.target.value })}
          />
        </div>
        <div>
          <label className={label} htmlFor="pantry-opened">
            Aberto em
          </label>
          <input
            id="pantry-opened"
            type="date"
            className={input}
            value={form.openedOn}
            onChange={(e) => setForm({ ...form, openedOn: e.target.value })}
          />
        </div>
        <div>
          <label className={label} htmlFor="pantry-expires">
            Validade informada por você
          </label>
          <input
            id="pantry-expires"
            type="date"
            className={input}
            value={form.expiresOn}
            onChange={(e) => setForm({ ...form, expiresOn: e.target.value })}
          />
          <p className="mt-1 text-xs text-muted-foreground">
            Só preencha com a data da embalagem. A loja não estima validade.
          </p>
        </div>
        <div>
          <label className={label} htmlFor="pantry-frequency">
            Você consome 1 unidade a cada quantos dias?
          </label>
          <input
            id="pantry-frequency"
            className={input}
            inputMode="decimal"
            value={form.consumptionFrequencyDays}
            onChange={(e) => setForm({ ...form, consumptionFrequencyDays: e.target.value })}
            placeholder="Ex.: 7 = 1 por semana. Vazio = sem previsão"
          />
        </div>
        <div className="sm:col-span-2">
          <label className={label} htmlFor="pantry-notes">
            Observações
          </label>
          <textarea
            id="pantry-notes"
            className={input}
            rows={2}
            value={form.notes}
            onChange={(e) => setForm({ ...form, notes: e.target.value })}
          />
        </div>
        <div className="flex gap-2 sm:col-span-2">
          <button type="submit" className={primaryBtn} disabled={busy === "save-item"}>
            Salvar item
          </button>
          <button type="button" className={outlineBtn} onClick={() => setForm(null)}>
            Cancelar
          </button>
        </div>
      </form>
    );

  return (
    <div className="min-h-screen bg-background">
      <Header />
      <main id="conteudo" tabIndex={-1} className="mx-auto max-w-3xl px-4 py-8">
        <h1 className="flex items-center gap-2 text-2xl font-bold">
          <Archive className="size-6 text-primary" /> Minha Despensa
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {pantry.signedIn ? (
            "Sua despensa fica salva na sua conta e aparece em qualquer aparelho."
          ) : (
            <>
              Como visitante, sua despensa fica só neste aparelho.{" "}
              <Link to="/conta" className="font-semibold text-primary underline">
                Entre na sua conta
              </Link>{" "}
              para guardá-la e importar pedidos entregues.
            </>
          )}
        </p>

        {pantry.loading || ordersQuery.isLoading ? (
          <PantrySkeleton />
        ) : (
          <>
            {/* Dashboard: real informado × estimativa, sem inventar nada */}
            <section className={box} aria-label="Resumo da despensa">
              <h2 className="font-semibold">Resumo</h2>
              <div className="mt-3 grid grid-cols-2 gap-3 text-center sm:grid-cols-4">
                {[
                  { value: active.length, text: "itens na despensa" },
                  { value: belowMin.length + zeroQty.length, text: "no mínimo ou zerados" },
                  {
                    value: expired.length + expiring.length,
                    text: "validade vencida ou perto",
                  },
                  { value: projected.length, text: "com projeção de consumo" },
                ].map((s) => (
                  <div key={s.text} className="rounded-lg border border-border p-3">
                    <p className="text-2xl font-bold">{s.value}</p>
                    <p className="text-xs text-muted-foreground">{s.text}</p>
                  </div>
                ))}
              </div>
              <p className="mt-3 text-xs text-muted-foreground">
                Quantidade <b>real</b> é a que você informa. <b>Estimativa</b> só aparece quando há
                base (frequência que você informou ou histórico de consumo registrado) e nunca
                substitui a real. Validade só existe se você informar a data da embalagem.
                {lastInformed && <> Última informação registrada em {fmtDate(lastInformed)}.</>}
              </p>
            </section>

            {/* Alertas configuráveis — só nesta página, sem envio */}
            <section className={box} aria-label="Alertas e preferências">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h2 className="font-semibold">Alertas</h2>
                <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                  <BellOff className="size-3.5" /> Avisos só nesta página — nada é enviado por
                  e-mail, WhatsApp ou notificação.
                </span>
              </div>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                {prefSwitch(
                  "Mostrar alertas",
                  prefs.alertsEnabled,
                  (v) => ({ alertsEnabled: v }),
                  "Mostrar alertas da despensa",
                )}
                {prefSwitch(
                  "Acabando / no mínimo",
                  prefs.lowStockAlerts,
                  (v) => ({ lowStockAlerts: v }),
                  "Alertas de acabando e mínimo",
                )}
                {prefSwitch(
                  "Validade informada",
                  prefs.expiryAlerts,
                  (v) => ({ expiryAlerts: v }),
                  "Alertas de validade",
                )}
                {prefSwitch(
                  "Acabou, hora de recomprar",
                  prefs.repurchaseAlerts,
                  (v) => ({ repurchaseAlerts: v }),
                  "Alertas de recompra",
                )}
                {daysInput(
                  "Avisar validade em até",
                  prefs.expiryWarningDays,
                  (v) => ({ expiryWarningDays: v }),
                  "Dias de antecedência do alerta de validade",
                )}
                {daysInput(
                  "Avisar acabando em até",
                  prefs.runningOutWarningDays,
                  (v) => ({ runningOutWarningDays: v }),
                  "Dias de antecedência do alerta de acabando",
                )}
                <label className="flex items-center justify-between gap-3 text-sm">
                  Recomendações e receitas (neste aparelho)
                  <Switch
                    checked={recommendations}
                    onCheckedChange={toggleRecommendations}
                    aria-label="Mostrar recomendações e receitas compatíveis"
                  />
                </label>
                <label className="flex items-center justify-between gap-3 text-sm">
                  Categoria padrão de item novo
                  <select
                    className="rounded border border-input bg-background px-2 py-1 text-sm"
                    value={prefs.defaultCategory}
                    aria-label="Categoria padrão de item novo"
                    onChange={(e) =>
                      void run("pref-category", () =>
                        pantry.setPreferences({
                          defaultCategory: e.target.value as PantryCategory,
                        }),
                      )
                    }
                  >
                    {PANTRY_CATEGORIES.map((c) => (
                      <option key={c} value={c}>
                        {PANTRY_CATEGORY_LABEL[c]}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {!prefs.alertsEnabled ? (
                <p className="mt-3 text-sm text-muted-foreground">
                  Alertas desligados por você. Ligue acima para ver mínimo, validade e itens
                  acabando.
                </p>
              ) : coreAlerts.length || extraAlerts.length ? (
                <ul className="mt-3 space-y-2 text-sm">
                  {coreAlerts.map((a) => (
                    <li key={`${a.kind}-${a.clientKey}`} className="flex items-start gap-2">
                      <AlertTriangle
                        className={`mt-0.5 size-4 shrink-0 ${
                          a.severity === "info" ? "text-primary" : "text-destructive"
                        }`}
                      />
                      <span className="flex-1">{alertText(a)}</span>
                      {a.productId && byId(a.productId) && (
                        <button
                          className={outlineBtn}
                          disabled={!isAvailable(byId(a.productId)!)}
                          onClick={() =>
                            addToCartReport([{ name: a.name, productId: a.productId, qty: 1 }])
                          }
                        >
                          Comprar
                        </button>
                      )}
                    </li>
                  ))}
                  {extraAlerts.map((a) => (
                    <li key={a.key} className="flex items-start gap-2">
                      <Clock className="mt-0.5 size-4 shrink-0 text-primary" />
                      <span className="flex-1">{a.text}</span>
                      {a.productId && byId(a.productId) && (
                        <button
                          className={outlineBtn}
                          disabled={!isAvailable(byId(a.productId)!)}
                          onClick={() =>
                            addToCartReport([
                              { name: byId(a.productId!)!.name, productId: a.productId, qty: 1 },
                            ])
                          }
                        >
                          Comprar
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-3 text-sm text-muted-foreground">
                  Nenhum alerta agora, com base no que você informou.
                </p>
              )}
            </section>

            {/* Adicionar: manual ou do catálogo */}
            <section className={box}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h2 className="font-semibold">Adicionar à despensa</h2>
                <button
                  className={outlineBtn}
                  onClick={() =>
                    setForm(form && !form.entry ? null : emptyForm(prefs.defaultCategory))
                  }
                >
                  <Plus className="size-3.5" /> Item manual
                </button>
              </div>
              <div className="relative mt-3">
                <Search className="pointer-events-none absolute left-3 top-2.5 size-4 text-muted-foreground" />
                <input
                  className={`${input} pl-9`}
                  type="search"
                  placeholder="Buscar produto da loja para salvar na despensa"
                  value={catalogSearch}
                  onChange={(e) => setCatalogSearch(e.target.value)}
                  aria-label="Buscar produto da loja"
                />
              </div>
              {catalogResults.length > 0 && (
                <ul className="mt-2 divide-y divide-border text-sm">
                  {catalogResults.map((p) => (
                    <li key={p.id} className="flex items-center gap-3 py-2">
                      <span className="size-9 shrink-0 overflow-hidden rounded-md" aria-hidden>
                        <ProductImage product={p} compact />
                      </span>
                      <span className="min-w-0 flex-1 truncate">{p.name}</span>
                      <span className="text-xs text-muted-foreground">{formatBRL(p.price)}</span>
                      <button
                        className={outlineBtn}
                        disabled={pantry.has(p.id)}
                        onClick={() => pantry.addMany([{ productId: p.id, qty: 1 }], "catalog")}
                      >
                        {pantry.has(p.id) ? "Já está na despensa" : "Salvar"}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {form && !form.entry && renderForm()}
            </section>

            {/* Itens por categoria, com filtro e seleção */}
            <section className={box}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h2 className="font-semibold">Meus itens ({active.length})</h2>
                <button
                  className={primaryBtn}
                  disabled={!active.some((e) => e.productId)}
                  onClick={pantryReview}
                >
                  <ShoppingCart className="size-4" /> Revisar recompra de todos
                </button>
              </div>

              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  className={categoryFilter === "all" ? primaryBtn : outlineBtn}
                  onClick={() => setCategoryFilter("all")}
                >
                  Todas ({active.length})
                </button>
                {PANTRY_CATEGORIES.filter((c) => active.some((e) => e.category === c)).map((c) => (
                  <button
                    key={c}
                    className={categoryFilter === c ? primaryBtn : outlineBtn}
                    onClick={() => setCategoryFilter(c)}
                  >
                    {PANTRY_CATEGORY_LABEL[c]} ({active.filter((e) => e.category === c).length})
                  </button>
                ))}
                <label className="ml-auto inline-flex items-center gap-2 text-xs font-semibold">
                  <input
                    type="checkbox"
                    checked={onlyAttention}
                    onChange={(e) => setOnlyAttention(e.target.checked)}
                  />
                  Só os que pedem atenção
                </label>
              </div>
              <input
                className={`${input} mt-3`}
                type="search"
                placeholder="Filtrar pelo nome"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                aria-label="Filtrar itens pelo nome"
              />

              {selected.size > 0 && (
                <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-primary/40 p-3 text-sm">
                  <span className="font-semibold">{selected.size} selecionado(s)</span>
                  <button
                    className={primaryBtn}
                    onClick={() =>
                      addToCartReport(
                        active
                          .filter((e) => selected.has(entryKey(e)))
                          .map((e) => ({
                            name: nameOf(e),
                            productId: e.productId,
                            qty: Math.max(1, e.qty),
                          })),
                      )
                    }
                  >
                    <ShoppingCart className="size-4" /> Adicionar selecionados ao carrinho
                  </button>
                  <button className={outlineBtn} onClick={() => setSelected(new Set())}>
                    Limpar seleção
                  </button>
                  <span className="text-xs text-muted-foreground">
                    Só entram os disponíveis na loja; os demais são listados no relatório.
                  </span>
                </div>
              )}

              {cartReport && (cartReport.added.length > 0 || cartReport.skipped.length > 0) && (
                <div
                  className="mt-3 rounded-lg border border-border p-3 text-sm"
                  aria-live="polite"
                >
                  {cartReport.added.length > 0 && (
                    <p>
                      <b>Adicionados:</b> {cartReport.added.join(", ")}.
                    </p>
                  )}
                  {cartReport.skipped.length > 0 && (
                    <p className="mt-1">
                      <b>Não adicionados:</b> {cartReport.skipped.join("; ")}.
                    </p>
                  )}
                  <button className={`${outlineBtn} mt-2`} onClick={() => setCartReport(null)}>
                    Fechar relatório
                  </button>
                </div>
              )}

              {!active.length ? (
                <p className="mt-3 text-sm text-muted-foreground">
                  Sua despensa está vazia. Adicione um item manual, busque um produto da loja acima
                  ou importe um pedido entregue.
                </p>
              ) : !visible.length ? (
                <p className="mt-3 text-sm text-muted-foreground">Nenhum item com esse filtro.</p>
              ) : (
                grouped.map((group) => (
                  <div key={group.category} className="mt-4">
                    <h3 className="text-sm font-bold uppercase tracking-wide text-muted-foreground">
                      {PANTRY_CATEGORY_LABEL[group.category]}
                    </h3>
                    <ul className="divide-y divide-border">
                      {group.items.map((e) => {
                        const key = entryKey(e);
                        const p = e.productId ? byId(e.productId) : undefined;
                        const off = !!e.productId && (!p || !isAvailable(p));
                        const est = estimates.get(key);
                        const expiresIn = daysUntil(e.expiresOn);
                        const isFav = e.productId ? favoritesApi.isFavorite(e.productId) : false;
                        return (
                          <li key={key} className="py-3 text-sm">
                            <div className="flex items-start gap-3">
                              <input
                                type="checkbox"
                                className="mt-2"
                                checked={selected.has(key)}
                                onChange={() => toggleSelected(key)}
                                aria-label={`Selecionar ${nameOf(e)}`}
                              />
                              {p ? (
                                <span
                                  className="size-10 shrink-0 overflow-hidden rounded-md"
                                  aria-hidden
                                >
                                  <ProductImage product={p} compact />
                                </span>
                              ) : (
                                <span
                                  className="flex size-10 shrink-0 items-center justify-center rounded-md bg-muted"
                                  aria-hidden
                                >
                                  <Package className="size-5 text-muted-foreground" />
                                </span>
                              )}
                              <span className="min-w-0 flex-1">
                                {p?.slug ? (
                                  <Link
                                    to="/produto/$slug"
                                    params={{ slug: p.slug }}
                                    className="font-medium hover:underline"
                                  >
                                    {nameOf(e)}
                                  </Link>
                                ) : (
                                  <span className="font-medium">{nameOf(e)}</span>
                                )}
                                <span className="block text-xs text-muted-foreground">
                                  {e.productId
                                    ? off
                                      ? "Indisponível na loja no momento"
                                      : formatBRL(p!.price)
                                    : "Item manual"}{" "}
                                  · {SOURCE_LABEL[e.source]}
                                  {e.minQty != null && ` · mínimo ${fmtQty(e.minQty)} ${e.unit}`}
                                </span>
                                <span className="mt-1 block">
                                  <b>Real:</b> {fmtQty(e.qty)} {e.unit}
                                  {e.informedAt && (
                                    <span className="text-xs text-muted-foreground">
                                      {" "}
                                      (informado em {fmtDate(e.informedAt)})
                                    </span>
                                  )}
                                  {est?.status === "estimated" ? (
                                    <span className="text-muted-foreground">
                                      {" "}
                                      · <b>Estimativa:</b> ~{fmtQty(est.estimatedQty ?? 0)} {e.unit}
                                      {est.daysRemaining != null &&
                                        ` · dura ~${Math.max(0, Math.round(est.daysRemaining))} dia(s)`}
                                      {est.runsOutOn && ` · até ~${fmtDate(est.runsOutOn)}`} (
                                      {est.basis === "frequency"
                                        ? "pela frequência que você informou"
                                        : `por ${est.consumptionEvents} consumo(s) registrado(s)`}
                                      )
                                    </span>
                                  ) : est?.status === "empty" ? (
                                    <span className="text-muted-foreground"> · acabou</span>
                                  ) : (
                                    <span className="text-xs text-muted-foreground">
                                      {" "}
                                      · sem estimativa (informe a frequência de consumo ou registre
                                      consumos)
                                    </span>
                                  )}
                                </span>
                                <span className="block text-xs text-muted-foreground">
                                  {e.acquiredOn && <>Adquirido em {fmtDate(e.acquiredOn)}. </>}
                                  {e.openedOn && <>Aberto em {fmtDate(e.openedOn)}. </>}
                                  {e.expiresOn ? (
                                    <span
                                      className={
                                        expiresIn != null && expiresIn < 0
                                          ? "font-semibold text-destructive"
                                          : ""
                                      }
                                    >
                                      Validade informada: {fmtDate(e.expiresOn)}
                                      {expiresIn != null &&
                                        (expiresIn < 0
                                          ? ` (vencida há ${-expiresIn} dia(s))`
                                          : ` (em ${expiresIn} dia(s))`)}
                                      .{" "}
                                    </span>
                                  ) : (
                                    <>Validade não informada. </>
                                  )}
                                  {e.consumptionFrequencyDays != null &&
                                    `Você consome 1 ${e.unit} a cada ${fmtQty(e.consumptionFrequencyDays)} dia(s). `}
                                  {e.notes && <>Obs.: {e.notes}</>}
                                </span>
                              </span>
                              <div className="flex shrink-0 items-center rounded-lg border border-border">
                                <button
                                  aria-label={`Diminuir ${nameOf(e)}`}
                                  className="p-1.5"
                                  onClick={() => pantry.setQty(e, Math.max(0, e.qty - 1))}
                                >
                                  <Minus className="size-3.5" />
                                </button>
                                <span className="w-8 text-center">{fmtQty(e.qty)}</span>
                                <button
                                  aria-label={`Aumentar ${nameOf(e)}`}
                                  className="p-1.5"
                                  onClick={() => pantry.setQty(e, e.qty + 1)}
                                >
                                  <Plus className="size-3.5" />
                                </button>
                              </div>
                            </div>
                            <div className="mt-2 flex flex-wrap gap-2 pl-8">
                              <button
                                className={outlineBtn}
                                onClick={() => {
                                  setChangeFor(changeFor === key ? null : key);
                                  setChangeKind("consume");
                                  setChangeAmount("1");
                                }}
                              >
                                Registrar consumo / ajuste / reposição
                              </button>
                              <button
                                className={outlineBtn}
                                onClick={() => setForm(formFromEntry(e))}
                              >
                                <Pencil className="size-3.5" /> Editar
                              </button>
                              {e.productId && (
                                <button
                                  className={outlineBtn}
                                  aria-pressed={isFav}
                                  onClick={() =>
                                    void run(`fav-${key}`, () =>
                                      favoritesApi.toggleFavorite(p ?? e.productId!),
                                    )
                                  }
                                >
                                  <Heart
                                    className={`size-3.5 ${isFav ? "fill-current text-destructive" : ""}`}
                                  />
                                  {isFav ? "Favorito" : "Favoritar"}
                                </button>
                              )}
                              <button
                                className={outlineBtn}
                                onClick={() =>
                                  void run(
                                    `archive-${key}`,
                                    () =>
                                      pantry.saveItem({
                                        ...(e.id ? { id: e.id } : {}),
                                        clientKey: e.clientKey,
                                        archivedAt: new Date().toISOString(),
                                      }),
                                    "Item arquivado. Ele sai dos alertas, sem apagar o histórico.",
                                  )
                                }
                              >
                                <Archive className="size-3.5" /> Arquivar
                              </button>
                              <button
                                className={outlineBtn}
                                onClick={() =>
                                  void run(
                                    `remove-${key}`,
                                    () => pantry.remove(e),
                                    "Item removido da despensa.",
                                  )
                                }
                              >
                                <Trash2 className="size-3.5" /> Remover
                              </button>
                            </div>
                            {changeFor === key && (
                              <div className="mt-2 flex flex-wrap items-end gap-2 rounded-lg border border-border p-3 pl-8">
                                <div>
                                  <label className={label} htmlFor={`kind-${key}`}>
                                    Tipo
                                  </label>
                                  <select
                                    id={`kind-${key}`}
                                    className={input}
                                    value={changeKind}
                                    onChange={(ev) => setChangeKind(ev.target.value as ChangeKind)}
                                  >
                                    <option value="consume">Consumi</option>
                                    <option value="restock">Repus / comprei mais</option>
                                    <option value="adjust">Ajustar para a quantidade real</option>
                                  </select>
                                </div>
                                <div>
                                  <label className={label} htmlFor={`amount-${key}`}>
                                    {changeKind === "adjust"
                                      ? `Quantidade real agora (${e.unit})`
                                      : `Quantidade (${e.unit})`}
                                  </label>
                                  <input
                                    id={`amount-${key}`}
                                    className={`${input} w-28`}
                                    inputMode="decimal"
                                    value={changeAmount}
                                    onChange={(ev) => setChangeAmount(ev.target.value)}
                                  />
                                </div>
                                <div className="min-w-40 flex-1">
                                  <label className={label} htmlFor={`note-${key}`}>
                                    Observação (opcional)
                                  </label>
                                  <input
                                    id={`note-${key}`}
                                    className={input}
                                    value={changeNote}
                                    onChange={(ev) => setChangeNote(ev.target.value)}
                                  />
                                </div>
                                <button
                                  className={primaryBtn}
                                  disabled={busy === `change-${key}`}
                                  onClick={() => applyChange(e)}
                                >
                                  Registrar
                                </button>
                              </div>
                            )}
                            {form?.entry && entryKey(form.entry) === key && renderForm()}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ))
              )}

              {archived.length > 0 && (
                <div className="mt-4">
                  <h3 className="text-sm font-bold uppercase tracking-wide text-muted-foreground">
                    Arquivados ({archived.length})
                  </h3>
                  <ul className="divide-y divide-border text-sm">
                    {archived.map((e) => (
                      <li key={entryKey(e)} className="flex flex-wrap items-center gap-3 py-2.5">
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">{nameOf(e)}</span>
                          <span className="text-xs text-muted-foreground">
                            Arquivado em {fmtDate(e.archivedAt)} · fora dos alertas e sugestões
                          </span>
                        </span>
                        <button
                          className={outlineBtn}
                          onClick={() =>
                            void run(
                              `restore-${entryKey(e)}`,
                              () =>
                                pantry.saveItem({
                                  ...(e.id ? { id: e.id } : {}),
                                  clientKey: e.clientKey,
                                  archivedAt: null,
                                }),
                              "Item restaurado.",
                            )
                          }
                        >
                          Restaurar
                        </button>
                        <button
                          className={outlineBtn}
                          onClick={() =>
                            void run(
                              `remove-${entryKey(e)}`,
                              () => pantry.remove(e),
                              "Item removido da despensa.",
                            )
                          }
                        >
                          <Trash2 className="size-3.5" /> Remover
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </section>

            {/* Reposição sugerida -> lista de compras / carrinho */}
            {recommendations && (
              <section className={box} aria-label="Sugestões de reposição">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <h2 className="font-semibold">Reposição sugerida</h2>
                  <div className="flex flex-wrap gap-2">
                    <button
                      className={outlineBtn}
                      disabled={!suggestions.length || busy === "list"}
                      onClick={() => void generateReplenishmentList()}
                    >
                      <ListPlus className="size-3.5" /> Gerar lista de reposição
                    </button>
                    <button
                      className={primaryBtn}
                      disabled={!suggestions.some((s) => s.productId)}
                      onClick={() =>
                        addToCartReport(
                          suggestions.map((s) => ({
                            name: s.name,
                            productId: s.productId,
                            qty: s.suggestedQty,
                          })),
                        )
                      }
                    >
                      <ShoppingCart className="size-4" /> Adicionar ao carrinho
                    </button>
                  </div>
                </div>
                {!suggestions.length ? (
                  <p className="mt-3 text-sm text-muted-foreground">
                    Nada para repor agora com base no mínimo, na validade e no consumo que você
                    informou.
                  </p>
                ) : (
                  <ul className="mt-3 space-y-1.5 text-sm">
                    {suggestions.map((s) => (
                      <li key={s.clientKey} className="flex items-center gap-2">
                        <Clock className="size-4 shrink-0 text-primary" />
                        <span className="flex-1">
                          <b>{s.name}</b> — repor {fmtQty(s.suggestedQty)} {s.unit} (
                          {SUGGESTION_REASON[s.reason] ?? s.reason}; em casa {fmtQty(s.currentQty)}{" "}
                          {s.unit}
                          {s.minQty != null && `, mínimo ${fmtQty(s.minQty)}`})
                          {!s.productId && (
                            <span className="text-muted-foreground">
                              {" "}
                              · item manual (entra na lista, não no carrinho)
                            </span>
                          )}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                <p className="mt-2 text-xs text-muted-foreground">
                  A lista gerada fica em{" "}
                  <Link to="/listas" className="font-semibold text-primary underline">
                    Minhas listas
                  </Link>
                  , incluindo itens manuais. No carrinho entram só os disponíveis, com relatório dos
                  que ficaram de fora.
                </p>
              </section>
            )}

            {/* Pedidos: importar só entregue; recompra preservada */}
            <section className={box}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h2 className="font-semibold">Pedidos anteriores</h2>
                {lastOrder && (
                  <button
                    className={primaryBtn}
                    onClick={() => startReview("Última compra", lastOrder.items)}
                  >
                    <RotateCcw className="size-4" /> Repetir última compra
                  </button>
                )}
              </div>
              {!orders.length ? (
                <div className="mt-3 text-sm text-muted-foreground">
                  Você ainda não tem compras anteriores.{" "}
                  <Link to="/" className="font-semibold text-primary underline">
                    Começar a comprar
                  </Link>
                </div>
              ) : (
                <ul className="mt-3 space-y-3">
                  {orders.map((o) => {
                    const delivered = o.status === "delivered";
                    return (
                      <li key={o.id} className="rounded-lg border border-border p-3 text-sm">
                        <p>
                          <b>{o.label}</b> · {fmtDate(o.createdAt)} · {formatBRL(o.total)} ·{" "}
                          {o.items.length} itens
                          {o.status
                            ? ` · ${ORDER_STATUS_LABEL[o.status] ?? o.status}`
                            : " · sem confirmação de entrega"}
                          {delivered && o.deliveredAt && (
                            <> · entregue em {fmtDate(o.deliveredAt)}</>
                          )}
                        </p>
                        <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">
                          {o.items.map((i) => `${i.qty}x ${i.name}`).join(", ")}
                        </p>
                        <div className="mt-2 flex flex-wrap gap-2">
                          <button
                            className={outlineBtn}
                            onClick={() => startReview(o.label, o.items)}
                          >
                            <RotateCcw className="size-3.5" /> Comprar de novo
                          </button>
                          <button
                            className={outlineBtn}
                            disabled={!delivered || busy === `import-${o.id}`}
                            title={
                              delivered
                                ? undefined
                                : "A importação para a despensa é liberada quando o pedido é entregue."
                            }
                            onClick={() =>
                              void run(
                                `import-${o.id}`,
                                () => pantry.importDeliveredOrder(o.id),
                                "Itens do pedido entregue importados para a despensa.",
                              )
                            }
                          >
                            <Archive className="size-3.5" /> Importar para a despensa
                          </button>
                          {!delivered && (
                            <span className="self-center text-xs text-muted-foreground">
                              Importação disponível após a entrega.
                            </span>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            {/* Receitas compatíveis com o que já tem em casa */}
            {recommendations && active.length > 0 && (
              <section className={box} aria-label="Receitas com o que você tem">
                <h2 className="flex items-center gap-2 font-semibold">
                  <ChefHat className="size-5 text-primary" /> Receitas com o que você tem
                </h2>
                {!recipeMatches.length ? (
                  <p className="mt-3 text-sm text-muted-foreground">
                    Nenhuma receita combina com os itens atuais da despensa.{" "}
                    <Link to="/receitas" className="font-semibold text-primary underline">
                      Ver todas as receitas
                    </Link>
                  </p>
                ) : (
                  <ul className="mt-3 space-y-3 text-sm">
                    {recipeMatches.map(({ recipe, compat }) => {
                      const have = compat.lines.filter((l) => l.status === "have");
                      const low = compat.lines.filter((l) => l.status === "low");
                      const missing = compat.lines.filter(
                        (l) => l.status === "missing" || l.status === "expired",
                      );
                      return (
                        <li key={recipe.slug} className="rounded-lg border border-border p-3">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <Link
                              to="/receitas/$slug"
                              params={{ slug: recipe.slug }}
                              className="font-semibold hover:underline"
                            >
                              {recipe.emoji} {recipe.name}
                            </Link>
                            <span className="text-xs font-semibold text-primary">
                              Você já tem {Math.round(compat.score * 100)}% dos ingredientes
                            </span>
                          </div>
                          {have.length > 0 && (
                            <p className="mt-1 text-xs text-muted-foreground">
                              Na despensa: {have.map((l) => l.name).join(", ")}.
                            </p>
                          )}
                          {low.length > 0 && (
                            <p className="mt-1 text-xs text-muted-foreground">
                              Tem pouco: {low.map((l) => l.name).join(", ")}.
                            </p>
                          )}
                          {missing.length > 0 && (
                            <p className="mt-1 text-xs text-muted-foreground">
                              Falta:{" "}
                              {missing
                                .map((l) =>
                                  l.status === "expired" ? `${l.name} (vencido)` : l.name,
                                )
                                .join(", ")}
                              .
                            </p>
                          )}
                          <div className="mt-2 flex flex-wrap gap-2">
                            <Link
                              to="/receitas/$slug"
                              params={{ slug: recipe.slug }}
                              className={outlineBtn}
                            >
                              Ver receita
                            </Link>
                            {missing.some((l) => l.productId) && (
                              <button
                                className={outlineBtn}
                                onClick={() =>
                                  addToCartReport(
                                    missing.map((l) => ({
                                      name: l.name,
                                      productId: l.productId,
                                      qty: 1,
                                    })),
                                  )
                                }
                              >
                                <ShoppingCart className="size-3.5" /> Adicionar faltantes ao
                                carrinho
                              </button>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            )}

            {/* Favoritos e recorrências */}
            <section className={box} aria-label="Favoritos e recorrências">
              <h2 className="font-semibold">Favoritos e recorrências</h2>
              <div className="mt-3 flex flex-wrap gap-2">
                <Link to="/favoritos" className={outlineBtn}>
                  <Heart className="size-3.5" /> Meus favoritos ({favoritesApi.favorites.length})
                </Link>
                <Link to="/listas" className={outlineBtn}>
                  <ListPlus className="size-3.5" /> Minhas listas
                </Link>
                <Link to="/conta" className={outlineBtn}>
                  <Repeat className="size-3.5" /> Gerenciar recorrências
                </Link>
                {favoritesNotInPantry.length > 0 && (
                  <button
                    className={outlineBtn}
                    onClick={() =>
                      pantry.addMany(
                        favoritesNotInPantry.map((f) => ({ productId: f.productId, qty: 1 })),
                        "favorite",
                      )
                    }
                  >
                    <Archive className="size-3.5" /> Salvar {favoritesNotInPantry.length}{" "}
                    favorito(s) na despensa
                  </button>
                )}
              </div>
              {!pantry.signedIn ? (
                <p className="mt-3 text-sm text-muted-foreground">
                  Entre na sua conta para ver suas recorrências aqui.
                </p>
              ) : subscriptions.isLoading ? (
                <p className="mt-3 text-sm text-muted-foreground">Carregando recorrências…</p>
              ) : subscriptions.isError ? (
                <p className="mt-3 text-sm text-muted-foreground">
                  Não foi possível carregar suas recorrências agora. Gerencie em{" "}
                  <Link to="/conta" className="font-semibold text-primary underline">
                    Minha conta
                  </Link>
                  .
                </p>
              ) : !subscriptions.data?.length ? (
                <p className="mt-3 text-sm text-muted-foreground">
                  Você ainda não tem recorrências. Elas são criadas na página do produto e
                  gerenciadas em Minha conta — nada é comprado automaticamente.
                </p>
              ) : (
                <ul className="mt-3 divide-y divide-border text-sm">
                  {subscriptions.data.map((s) => {
                    const p = s.product_id ? byId(s.product_id) : undefined;
                    return (
                      <li key={s.id} className="flex flex-wrap items-center gap-3 py-2.5">
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-medium">
                            {p?.name ?? "Produto fora do catálogo"}
                          </span>
                          <span className="text-xs text-muted-foreground">
                            {s.quantity}x ·{" "}
                            {FREQUENCY_LABEL[s.frequency_days as 7 | 15 | 30] ??
                              `A cada ${s.frequency_days} dias`}{" "}
                            · próxima em {fmtDate(s.next_date)} · {STATUS_LABEL[s.status]}
                          </span>
                        </span>
                        <button
                          className={outlineBtn}
                          disabled={!s.product_id || pantry.has(s.product_id)}
                          onClick={() =>
                            pantry.addMany(
                              s.product_id ? [{ productId: s.product_id, qty: s.quantity }] : [],
                              "subscription",
                            )
                          }
                        >
                          {s.product_id && pantry.has(s.product_id)
                            ? "Já está na despensa"
                            : "Salvar na despensa"}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            {/* Histórico de consumo */}
            <section className={box} aria-label="Histórico da despensa">
              <h2 className="flex items-center gap-2 font-semibold">
                <CalendarClock className="size-5 text-primary" /> Histórico de consumo e ajustes
              </h2>
              {!events.length ? (
                <p className="mt-3 text-sm text-muted-foreground">
                  Nenhum registro ainda. Ao registrar consumo, ajuste ou reposição, o histórico
                  aparece aqui e ajuda nas estimativas.
                </p>
              ) : (
                <>
                  <ul className="mt-3 divide-y divide-border text-sm">
                    {(showAllEvents ? events : events.slice(0, 15)).map((ev, i) => {
                      const entry =
                        entries.find((e) => e.clientKey === ev.itemClientKey) ??
                        entries.find((e) => ev.productId && e.productId === ev.productId);
                      return (
                        <li key={ev.id ?? i} className="flex flex-wrap gap-x-2 py-2">
                          <span className="font-semibold">{EVENT_LABEL[ev.kind]}</span>
                          <span>
                            {entry ? nameOf(entry) : (ev.nameSnapshot ?? "Item removido")}
                          </span>
                          <span className="text-muted-foreground">
                            {ev.qtyDelta > 0 ? "+" : ""}
                            {fmtQty(ev.qtyDelta)} {entry?.unit ?? "un"}
                            {ev.qtyAfter != null && ` → ficou ${fmtQty(ev.qtyAfter)}`}
                          </span>
                          {ev.note && <span className="text-muted-foreground">— {ev.note}</span>}
                          <span className="ml-auto text-xs text-muted-foreground">
                            {fmtDate(ev.occurredAt)}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                  {events.length > 15 && (
                    <button
                      className={`${outlineBtn} mt-3`}
                      onClick={() => setShowAllEvents((v) => !v)}
                    >
                      {showAllEvents ? "Mostrar menos" : `Mostrar todos (${events.length})`}
                    </button>
                  )}
                </>
              )}
            </section>

            {/* Dados: exportar / excluir */}
            <section className={box} aria-label="Seus dados">
              <h2 className="font-semibold">Seus dados</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                Exporte sua despensa em JSON ou apague tudo. Apagar remove itens, histórico e
                preferências da despensa — não afeta pedidos, favoritos nem listas.
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  className={outlineBtn}
                  disabled={busy === "export"}
                  onClick={() => void exportJson()}
                >
                  <Download className="size-3.5" /> Exportar JSON
                </button>
                {!confirmDelete ? (
                  <button
                    className={`${outlineBtn} text-destructive`}
                    disabled={!entries.length && !events.length}
                    onClick={() => setConfirmDelete(true)}
                  >
                    <Trash2 className="size-3.5" /> Excluir toda a despensa
                  </button>
                ) : (
                  <span className="inline-flex flex-wrap items-center gap-2 rounded-lg border border-destructive/50 p-2 text-sm">
                    <b>Excluir tudo mesmo?</b> Isso não tem volta.
                    <button
                      className="rounded-lg bg-destructive px-3 py-1.5 text-xs font-semibold text-destructive-foreground disabled:opacity-50"
                      disabled={busy === "delete-all"}
                      onClick={() =>
                        void run("delete-all", () => pantry.deleteAll(), "Despensa excluída.").then(
                          (ok) => {
                            if (ok) {
                              setConfirmDelete(false);
                              setSelected(new Set());
                            }
                          },
                        )
                      }
                    >
                      Sim, excluir tudo
                    </button>
                    <button className={outlineBtn} onClick={() => setConfirmDelete(false)}>
                      Cancelar
                    </button>
                  </span>
                )}
              </div>
            </section>
          </>
        )}

        {/* Revisão de recompra (comportamento preservado) */}
        {review && (
          <section
            className="mt-6 rounded-xl border border-primary/40 bg-card p-5"
            aria-live="polite"
          >
            <h2 className="font-semibold">Confira antes de adicionar — {review.title}</h2>
            <ul className="mt-3 space-y-2 text-sm">
              {review.lines.map((l) => (
                <li key={l.item.productId} className="flex items-center gap-2">
                  {l.status === "unavailable" ? (
                    <AlertTriangle className="size-4 text-destructive" />
                  ) : l.status === "price-up" ? (
                    <ArrowUp className="size-4 text-destructive" />
                  ) : l.status === "price-down" ? (
                    <ArrowDown className="size-4 text-primary" />
                  ) : (
                    <span className="size-4" />
                  )}
                  {l.status !== "unavailable" && (
                    <input
                      type="number"
                      min={1}
                      max={99}
                      aria-label={`Quantidade de ${l.item.name}`}
                      value={l.item.qty}
                      onChange={(e) => setReviewQty(l.item.productId, Number(e.target.value))}
                      className="w-14 rounded border border-input bg-background px-1 py-0.5"
                    />
                  )}
                  <span className="flex-1">{l.item.name}</span>
                  <span className="text-xs text-muted-foreground">
                    {l.status === "unavailable"
                      ? "Indisponível — não será adicionado"
                      : l.status === "ok"
                        ? formatBRL(l.currentPrice!)
                        : `${l.status === "price-up" ? "Subiu" : "Baixou"}: ${formatBRL(l.item.price)} → ${formatBRL(l.currentPrice!)}`}
                  </span>
                </li>
              ))}
            </ul>
            <div className="mt-4 flex gap-2">
              <button
                onClick={confirmReview}
                disabled={review.lines.every((l) => l.status === "unavailable")}
                className="flex-1 rounded-lg bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground hover:bg-primary-dark disabled:opacity-50"
              >
                Confirmar e adicionar ao carrinho
              </button>
              <button
                onClick={() => setReview(null)}
                className="rounded-lg border border-border px-4 py-2.5 text-sm hover:bg-muted"
              >
                Cancelar
              </button>
            </div>
          </section>
        )}
      </main>
      <Footer />
    </div>
  );
}
