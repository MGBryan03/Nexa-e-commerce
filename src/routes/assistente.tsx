import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardList,
  Info,
  ListPlus,
  ShoppingCart,
} from "lucide-react";
import { toast } from "sonner";
import { Footer } from "@/components/Footer";
import { Header } from "@/components/Header";
import { routeError } from "@/components/RouteError";
import { STORE_NAME } from "@/config/store";
import { formatBRL, isAvailable } from "@/data/products";
import { getAssistantStatus, requestAssistantPlan } from "@/lib/assistant.functions";
import type { AssistantGoal, AssistantPlan } from "@/lib/assistant-core";
import { useAuth } from "@/lib/auth";
import { useCart } from "@/lib/cart";
import { useCatalog } from "@/lib/catalog";
import { useFavoritesLists } from "@/lib/lists";
import { usePantry, usePantryOrders } from "@/lib/pantry";
import { getSaleMode, getVariants, getWeightConfig } from "@/lib/product-sale";

/**
 * Fase 34 — assistente de compras (UI).
 *
 * Conversa estruturada sobre o núcleo determinístico: exemplos
 * clicáveis, texto livre e campos (orçamento, pessoas, preferências,
 * restrições) viram um pedido para `requestAssistantPlan`, que monta
 * o plano no servidor a partir do catálogo atual. Nenhum provedor de
 * IA está ativo — o banner diz isso e o status vem de
 * `getAssistantStatus`. Personalização é opt-in por toggle e só
 * envia ids de produto (favoritos/histórico/despensa), nunca nomes,
 * preços ou dados pessoais.
 *
 * O resultado é uma sugestão revisável: nada entra no carrinho sem
 * confirmação explícita, item indisponível no catálogo atual é
 * relatado (nunca some em silêncio) e nada aqui finaliza compra ou
 * cobra pagamento — isso continua sendo decisão da pessoa no
 * carrinho/checkout.
 */

export const Route = createFileRoute("/assistente")({
  head: () => ({
    meta: [
      { title: `Assistente de compras | ${STORE_NAME}` },
      {
        name: "description",
        content: `Monte listas de compras na loja ${STORE_NAME} a partir do catálogo atual: compra semanal, churrasco, receita, econômicos e limpeza, com orçamento e restrições.`,
      },
      { property: "og:title", content: `Assistente de compras | ${STORE_NAME}` },
      {
        property: "og:description",
        content: `Sugestões determinísticas do catálogo atual da loja ${STORE_NAME}, sem IA generativa ativa.`,
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
    links: [{ rel: "canonical", href: "/assistente" }],
  }),
  component: AssistentePage,
  errorComponent: routeError("assistente", "o assistente de compras"),
});

// ---------------------------------------------------------------------------
// Contrato com o servidor (assistant.functions.ts) e normalização defensiva
// ---------------------------------------------------------------------------

export interface AssistantPlanPayload {
  request: {
    goal: AssistantGoal;
    budgetReais?: number;
    people?: number;
    query?: string;
    preferences?: string[];
    restrictions?: string[];
  };
  personalization?: {
    favoriteIds?: string[];
    historyIds?: string[];
    pantryIds?: string[];
    excludePantry?: boolean;
  };
  text?: string;
}

export interface AssistantStatusView {
  mode: string | null;
  providerEnabled: boolean | null;
  message: string | null;
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** Aceita o status direto ou embrulhado em `{ status }`. */
export function normalizeAssistantStatus(value: unknown): AssistantStatusView {
  const root = asRecord(value);
  const inner = asRecord(root?.["status"]) ?? root;
  return {
    mode: typeof inner?.["mode"] === "string" ? inner["mode"] : null,
    providerEnabled:
      typeof inner?.["providerEnabled"] === "boolean" ? inner["providerEnabled"] : null,
    message: typeof inner?.["message"] === "string" ? inner["message"] : null,
  };
}

/** Aceita o plano direto (AssistantPlan) ou embrulhado em `{ plan }`. */
export function normalizeAssistantPlan(value: unknown): AssistantPlan | null {
  const root = asRecord(value);
  const inner = asRecord(root?.["plan"]) ?? root;
  if (!inner || !Array.isArray(inner["items"])) return null;
  const plan = inner as unknown as AssistantPlan;
  return {
    ...plan,
    title: typeof plan.title === "string" && plan.title ? plan.title : "Sugestão de lista",
    items: plan.items.filter(
      (item) => item && typeof item.productId === "string" && typeof item.name === "string",
    ),
    totalCents: Number.isFinite(plan.totalCents) ? plan.totalCents : 0,
    budgetCents: Number.isFinite(plan.budgetCents) ? plan.budgetCents : null,
    withinBudget: typeof plan.withinBudget === "boolean" ? plan.withinBudget : null,
    missing: Array.isArray(plan.missing) ? plan.missing.filter((m) => typeof m === "string") : [],
    warnings: Array.isArray(plan.warnings)
      ? plan.warnings.filter((w) => typeof w === "string")
      : [],
    explanation: typeof plan.explanation === "string" ? plan.explanation : "",
  };
}

/** "sem lactose, vegano; sem álcool" -> ["sem lactose", "vegano", "sem álcool"] */
export function parseAssistantListInput(value: string): string[] {
  return [
    ...new Set(
      value
        .split(/[,;\n]/)
        .map((part) => part.trim().slice(0, 80))
        .filter(Boolean),
    ),
  ].slice(0, 10);
}

const cents = (value: number) => formatBRL(value / 100);

// ---------------------------------------------------------------------------
// Formulário
// ---------------------------------------------------------------------------

interface AssistantForm {
  goal: AssistantGoal;
  text: string;
  budget: string;
  people: string;
  preferences: string;
  restrictions: string;
  useFavorites: boolean;
  useHistory: boolean;
  excludePantry: boolean;
}

const INITIAL_FORM: AssistantForm = {
  goal: "weekly",
  text: "",
  budget: "",
  people: "",
  preferences: "",
  restrictions: "",
  useFavorites: true,
  useHistory: false,
  excludePantry: false,
};

const GOAL_OPTIONS: { value: AssistantGoal; label: string }[] = [
  { value: "weekly", label: "Compra semanal" },
  { value: "barbecue", label: "Churrasco" },
  { value: "lasagna", label: "Lasanha (ingredientes)" },
  { value: "economical", label: "Compra econômica" },
  { value: "cleaning", label: "Limpeza da casa" },
  { value: "alternatives", label: "Alternativas para item em falta" },
  { value: "custom", label: "Lista personalizada (descreva abaixo)" },
];

interface AssistantExample {
  label: string;
  patch: Partial<AssistantForm>;
  /** Sem dados suficientes para rodar sozinho: só prepara o formulário. */
  needsText?: string;
}

const ASSISTANT_EXAMPLES: AssistantExample[] = [
  { label: "Compra semanal até R$ 200", patch: { goal: "weekly", budget: "200" } },
  { label: "Churrasco para 10 pessoas", patch: { goal: "barbecue", people: "10" } },
  { label: "Ingredientes para lasanha", patch: { goal: "lasagna" } },
  { label: "Produtos econômicos", patch: { goal: "economical" } },
  { label: "Limpeza da casa", patch: { goal: "cleaning" } },
  {
    label: "Alternativas para um item em falta",
    patch: { goal: "alternatives" },
    needsText: "Descreva o produto em falta (ex.: “leite integral 1L”) e toque em Montar sugestão.",
  },
];

const RESTRICTION_CHIPS = ["sem lactose", "sem glúten", "vegano", "sem álcool"];

const inputCls =
  "min-h-11 w-full rounded-lg border border-input bg-background px-3 text-sm outline-none focus:border-primary focus-visible:ring-2 focus-visible:ring-ring";
const labelCls = "block text-sm font-semibold text-foreground";
const hintCls = "mt-1 text-xs text-muted-foreground";
const primaryBtn =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-primary px-5 py-2 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50";
const ghostBtn =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-border px-4 py-2 text-sm font-medium transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50";
const chipCls =
  "min-h-11 rounded-full border border-border bg-card px-4 py-2 text-sm font-medium transition-colors hover:border-primary hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";

export function AssistentePage() {
  const { user } = useAuth();
  const { byId } = useCatalog();
  const { add, setDrawerOpen } = useCart();
  const lists = useFavoritesLists();
  const pantry = usePantry();
  const orders = usePantryOrders();

  const statusFn = useServerFn(getAssistantStatus) as () => Promise<unknown>;
  const planFn = useServerFn(requestAssistantPlan) as (args: {
    data: AssistantPlanPayload;
  }) => Promise<unknown>;

  const status = useQuery({
    queryKey: ["assistant", "status"],
    queryFn: async () => normalizeAssistantStatus(await statusFn()),
    retry: false,
    staleTime: 5 * 60_000,
  });

  const [form, setForm] = useState<AssistantForm>(INITIAL_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [plan, setPlan] = useState<AssistantPlan | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirmingCart, setConfirmingCart] = useState(false);
  const [cartReport, setCartReport] = useState<{ added: string[]; skipped: string[] } | null>(null);
  const [listName, setListName] = useState("");
  const [includeMissing, setIncludeMissing] = useState(true);
  const [savingList, setSavingList] = useState(false);
  const [savedListName, setSavedListName] = useState<string | null>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const resultRef = useRef<HTMLHeadingElement>(null);

  const favoriteIds = useMemo(
    () => [...new Set(lists.favorites.map((f) => f.productId))].slice(0, 200),
    [lists.favorites],
  );
  const historyIds = useMemo(() => {
    const ids: string[] = [];
    for (const order of orders.data ?? [])
      for (const item of order.items)
        if (item.productId && !ids.includes(item.productId)) ids.push(item.productId);
    return ids.slice(0, 200);
  }, [orders.data]);
  const pantryIds = useMemo(
    () =>
      [
        ...new Set(
          pantry.entries
            .filter((e) => e.productId && !e.archivedAt && e.qty > 0)
            .map((e) => e.productId as string),
        ),
      ].slice(0, 200),
    [pantry.entries],
  );

  const mutation = useMutation({
    mutationFn: async (payload: AssistantPlanPayload) =>
      normalizeAssistantPlan(await planFn({ data: payload })),
    onSuccess: (next) => {
      if (!next) {
        setFormError("O assistente respondeu num formato inesperado. Tente de novo.");
        return;
      }
      setPlan(next);
      setSelected(new Set(next.items.map((item) => item.productId)));
      setConfirmingCart(false);
      setCartReport(null);
      setSavedListName(null);
      setListName(`Assistente — ${next.title}`.slice(0, 80));
    },
  });

  useEffect(() => {
    if (plan) resultRef.current?.focus();
  }, [plan]);

  const patchForm = (patch: Partial<AssistantForm>) => setForm((cur) => ({ ...cur, ...patch }));

  const buildPayload = (current: AssistantForm): AssistantPlanPayload | string => {
    const text = current.text.trim().slice(0, 1000);
    if ((current.goal === "custom" || current.goal === "alternatives") && !text)
      return current.goal === "custom"
        ? "Descreva o que procura para a lista personalizada."
        : "Descreva o produto em falta para sugerirmos alternativas do catálogo.";

    let budgetReais: number | undefined;
    if (current.budget.trim()) {
      budgetReais = Number(current.budget.replace(/\./g, "").replace(",", "."));
      if (!Number.isFinite(budgetReais) || budgetReais <= 0)
        return "Informe um orçamento positivo (ex.: 200 ou 199,90) ou deixe em branco.";
    }
    let people: number | undefined;
    if (current.people.trim()) {
      people = Number(current.people);
      if (!Number.isInteger(people) || people < 1 || people > 200)
        return "Informe o número de pessoas entre 1 e 200 ou deixe em branco.";
    }
    const preferences = parseAssistantListInput(current.preferences);
    const restrictions = parseAssistantListInput(current.restrictions);

    const personalization: NonNullable<AssistantPlanPayload["personalization"]> = {};
    if (current.useFavorites && favoriteIds.length > 0) personalization.favoriteIds = favoriteIds;
    if (current.useHistory && historyIds.length > 0) personalization.historyIds = historyIds;
    if (current.excludePantry && pantryIds.length > 0) {
      personalization.pantryIds = pantryIds;
      personalization.excludePantry = true;
    }

    return {
      request: {
        goal: current.goal,
        ...(budgetReais !== undefined ? { budgetReais } : {}),
        ...(people !== undefined ? { people } : {}),
        ...(text && (current.goal === "custom" || current.goal === "alternatives")
          ? { query: text.slice(0, 500) }
          : {}),
        ...(preferences.length > 0 ? { preferences } : {}),
        ...(restrictions.length > 0 ? { restrictions } : {}),
      },
      ...(Object.keys(personalization).length > 0 ? { personalization } : {}),
      ...(text ? { text } : {}),
    };
  };

  const run = (current: AssistantForm) => {
    const payload = buildPayload(current);
    if (typeof payload === "string") {
      setFormError(payload);
      textRef.current?.focus();
      return;
    }
    setFormError(null);
    mutation.mutate(payload);
  };

  const runExample = (example: AssistantExample) => {
    const next = { ...form, ...example.patch };
    setForm(next);
    if (example.needsText && !next.text.trim()) {
      setFormError(example.needsText);
      textRef.current?.focus();
      return;
    }
    run(next);
  };

  const toggleRestriction = (chip: string) => {
    const current = parseAssistantListInput(form.restrictions);
    const next = current.includes(chip) ? current.filter((r) => r !== chip) : [...current, chip];
    patchForm({ restrictions: next.join(", ") });
  };

  const selectedItems = useMemo(
    () => (plan?.items ?? []).filter((item) => selected.has(item.productId)),
    [plan, selected],
  );
  const selectedTotalCents = selectedItems.reduce((sum, item) => sum + item.totalCents, 0);

  const confirmAddToCart = () => {
    const added: string[] = [];
    const skipped: string[] = [];
    for (const item of selectedItems) {
      const product = byId(item.productId);
      if (!product) {
        skipped.push(`${item.name} (fora do catálogo atual)`);
        continue;
      }
      if (!isAvailable(product)) {
        skipped.push(`${item.name} (esgotado no catálogo atual)`);
        continue;
      }
      if (getVariants(product).length > 0) {
        skipped.push(`${item.name} (escolha a opção na página do produto)`);
        continue;
      }
      const saleMode = getSaleMode(product);
      if (saleMode === "weight") {
        const cfg = getWeightConfig(product);
        if (!cfg || cfg.stepGrams <= 0) {
          skipped.push(`${item.name} (venda por peso sem configuração completa)`);
          continue;
        }
        // Quantidade do plano é em kg (preço por kg); o carrinho conta
        // incrementos de peso — converte para o peso estimado equivalente.
        add(product, {
          saleMode,
          qty: Math.max(1, Math.round((item.quantity * 1000) / cfg.stepGrams)),
        });
      } else {
        add(product, { saleMode, qty: Math.max(1, Math.floor(item.quantity)) });
      }
      added.push(item.name);
    }
    setConfirmingCart(false);
    setCartReport({ added, skipped });
    if (added.length > 0)
      toast.success(`${added.length} item(ns) adicionados ao carrinho.`, {
        action: { label: "Ver carrinho", onClick: () => setDrawerOpen(true) },
      });
  };

  const saveList = async () => {
    if (!plan || savingList) return;
    const name = listName.trim() || `Assistente — ${plan.title}`;
    const items = [
      ...selectedItems.map((item) => ({
        productId: item.productId,
        quantity: Math.max(1, Math.floor(item.quantity)),
      })),
      ...(includeMissing
        ? plan.missing.map((missing) => ({ manualName: missing.slice(0, 120), quantity: 1 }))
        : []),
    ];
    if (items.length === 0) {
      toast.info("Selecione ao menos um item para salvar a lista.");
      return;
    }
    setSavingList(true);
    try {
      const created = await lists.createList(name.slice(0, 80), items);
      setSavedListName(created.name);
      toast.success(`Lista “${created.name}” salva.`);
    } catch {
      toast.error("Não foi possível salvar a lista. Tente novamente.");
    } finally {
      setSavingList(false);
    }
  };

  const providerOff = status.data?.providerEnabled !== true;

  return (
    <>
      <Header />
      <main className="mx-auto max-w-5xl px-4 py-6">
        <h1 className="flex items-center gap-2 text-2xl font-bold text-foreground">
          <ClipboardList className="size-6 text-primary" aria-hidden /> Assistente de compras
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Diga o que você precisa — compra da semana, churrasco, uma receita, limpeza — e monte uma
          sugestão com produtos, preços e estoque do catálogo atual. Você revisa tudo antes de
          adicionar ao carrinho ou salvar como lista.
        </p>

        <div
          role="note"
          className="mt-4 flex gap-3 rounded-xl border border-border bg-card p-4 text-sm"
        >
          <Info className="mt-0.5 size-5 shrink-0 text-primary" aria-hidden />
          <div className="space-y-1">
            <p>
              <strong>Recomendações determinísticas, sem IA generativa ativa.</strong>{" "}
              {providerOff
                ? "Nenhum provedor de IA está habilitado: a sugestão segue regras fixas sobre o catálogo atual, seus favoritos/histórico/despensa somente se você ligar os toggles abaixo, e as preferências e restrições que você informar."
                : "O status do serviço indica um provedor habilitado; confira as informações abaixo antes de usar a sugestão."}
            </p>
            <p className="text-muted-foreground">
              Preços e estoque podem mudar até a confirmação do pedido. Para ingredientes e
              alergênicos, confira sempre o rótulo do produto — restrição sem atributo verificado no
              cadastro exclui o produto em vez de adivinhar.
              {status.isError
                ? " Não foi possível confirmar o status do serviço agora; a sugestão continua sendo montada pelas regras do catálogo."
                : ""}
            </p>
          </div>
        </div>

        <section aria-labelledby="assistente-exemplos" className="mt-6">
          <h2 id="assistente-exemplos" className="text-base font-semibold">
            Comece por um exemplo
          </h2>
          <div className="mt-3 flex flex-wrap gap-2">
            {ASSISTANT_EXAMPLES.map((example) => (
              <button
                key={example.label}
                type="button"
                className={chipCls}
                disabled={mutation.isPending}
                onClick={() => runExample(example)}
              >
                {example.label}
              </button>
            ))}
          </div>
        </section>

        <form
          className="mt-6 rounded-xl border border-border bg-card p-4 sm:p-5"
          aria-busy={mutation.isPending}
          onSubmit={(event) => {
            event.preventDefault();
            run(form);
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="assistente-objetivo" className={labelCls}>
                O que você quer montar?
              </label>
              <select
                id="assistente-objetivo"
                className={`${inputCls} mt-1`}
                value={form.goal}
                onChange={(e) => patchForm({ goal: e.target.value as AssistantGoal })}
              >
                {GOAL_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="assistente-orcamento" className={labelCls}>
                  Orçamento (R$)
                </label>
                <input
                  id="assistente-orcamento"
                  className={`${inputCls} mt-1`}
                  inputMode="decimal"
                  placeholder="Ex.: 200"
                  value={form.budget}
                  onChange={(e) => patchForm({ budget: e.target.value })}
                />
              </div>
              <div>
                <label htmlFor="assistente-pessoas" className={labelCls}>
                  Pessoas
                </label>
                <input
                  id="assistente-pessoas"
                  className={`${inputCls} mt-1`}
                  inputMode="numeric"
                  placeholder="Ex.: 4"
                  value={form.people}
                  onChange={(e) => patchForm({ people: e.target.value })}
                />
              </div>
            </div>
          </div>

          <div className="mt-4">
            <label htmlFor="assistente-texto" className={labelCls}>
              Descreva com suas palavras{" "}
              <span className="font-normal text-muted-foreground">
                {form.goal === "custom" || form.goal === "alternatives"
                  ? "(obrigatório neste objetivo)"
                  : "(opcional)"}
              </span>
            </label>
            <textarea
              id="assistente-texto"
              ref={textRef}
              className={`${inputCls} mt-1 min-h-24 py-2`}
              maxLength={1000}
              placeholder="Ex.: compra da semana até R$ 200 para 4 pessoas, sem lactose, prefiro marca própria"
              value={form.text}
              onChange={(e) => patchForm({ text: e.target.value })}
            />
            <p className={hintCls}>
              Não informe dados pessoais (CPF, endereço, telefone): eles não são necessários para
              montar a lista.
            </p>
          </div>

          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="assistente-preferencias" className={labelCls}>
                Preferências
              </label>
              <input
                id="assistente-preferencias"
                className={`${inputCls} mt-1`}
                placeholder="Ex.: marca própria, café forte"
                value={form.preferences}
                onChange={(e) => patchForm({ preferences: e.target.value })}
              />
              <p className={hintCls}>Separadas por vírgula. Só dão prioridade, não excluem.</p>
            </div>
            <div>
              <label htmlFor="assistente-restricoes" className={labelCls}>
                Restrições
              </label>
              <input
                id="assistente-restricoes"
                className={`${inputCls} mt-1`}
                placeholder="Ex.: sem lactose, alergia a amendoim"
                value={form.restrictions}
                onChange={(e) => patchForm({ restrictions: e.target.value })}
              />
              <div className="mt-2 flex flex-wrap gap-2">
                {RESTRICTION_CHIPS.map((chip) => {
                  const active = parseAssistantListInput(form.restrictions).includes(chip);
                  return (
                    <button
                      key={chip}
                      type="button"
                      aria-pressed={active}
                      className={`${chipCls} min-h-9 px-3 py-1 text-xs ${active ? "border-primary bg-primary/10 text-primary" : ""}`}
                      onClick={() => toggleRestriction(chip)}
                    >
                      {chip}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <fieldset className="mt-5">
            <legend className={labelCls}>Personalizar com os meus dados</legend>
            <p className={hintCls}>
              Somente os ids dos produtos são enviados, e apenas dos toggles ligados.
              {!user
                ? " Como visitante, favoritos, histórico e despensa são os salvos neste aparelho."
                : ""}
            </p>
            <div className="mt-2 grid gap-2 sm:grid-cols-3">
              {[
                {
                  key: "useFavorites" as const,
                  label: "Usar favoritos",
                  detail: `${favoriteIds.length} produto(s)`,
                  checked: form.useFavorites,
                },
                {
                  key: "useHistory" as const,
                  label: "Usar histórico de pedidos",
                  detail: `${historyIds.length} produto(s)`,
                  checked: form.useHistory,
                },
                {
                  key: "excludePantry" as const,
                  label: "Não sugerir o que já tenho na despensa",
                  detail: `${pantryIds.length} produto(s) com quantidade`,
                  checked: form.excludePantry,
                },
              ].map((toggle) => (
                <label
                  key={toggle.key}
                  className="flex min-h-11 cursor-pointer items-start gap-2 rounded-lg border border-border px-3 py-2 text-sm hover:bg-muted"
                >
                  <input
                    type="checkbox"
                    className="mt-0.5 size-4 shrink-0 accent-primary"
                    checked={toggle.checked}
                    onChange={(e) => patchForm({ [toggle.key]: e.target.checked })}
                  />
                  <span>
                    <span className="font-medium">{toggle.label}</span>
                    <span className="block text-xs text-muted-foreground">{toggle.detail}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>

          {formError && (
            <p role="alert" className="mt-4 flex gap-2 text-sm font-medium text-destructive">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden /> {formError}
            </p>
          )}
          {mutation.isError && (
            <p role="alert" className="mt-4 flex gap-2 text-sm font-medium text-destructive">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
              Não foi possível montar a sugestão agora. Confira a conexão e tente de novo — nada foi
              adicionado ao carrinho.
            </p>
          )}

          <button
            type="submit"
            className={`${primaryBtn} mt-5 w-full sm:w-auto`}
            disabled={mutation.isPending}
          >
            {mutation.isPending ? "Montando sugestão…" : "Montar sugestão"}
          </button>
        </form>

        {plan && (
          <section aria-labelledby="assistente-resultado" className="mt-6">
            <div className="rounded-xl border border-border bg-card p-4 sm:p-5">
              <h2
                id="assistente-resultado"
                ref={resultRef}
                tabIndex={-1}
                className="text-lg font-bold outline-none"
              >
                {plan.title}
              </h2>
              <div aria-live="polite" className="mt-1 space-y-1 text-sm">
                <p>
                  <strong>{plan.items.length} item(ns)</strong> · total pelos preços atuais:{" "}
                  <strong>{cents(plan.totalCents)}</strong>
                  {plan.budgetCents !== null && (
                    <>
                      {" "}
                      · orçamento de {cents(plan.budgetCents)} —{" "}
                      {plan.withinBudget ? (
                        <span className="font-semibold text-emerald-600">
                          dentro do orçamento (sobram {cents(plan.budgetCents - plan.totalCents)})
                        </span>
                      ) : (
                        <span className="font-semibold text-destructive">
                          acima do orçamento em {cents(plan.totalCents - plan.budgetCents)}
                        </span>
                      )}
                    </>
                  )}
                </p>
                {plan.explanation && <p className="text-muted-foreground">{plan.explanation}</p>}
              </div>

              {plan.items.length === 0 ? (
                <p className="mt-4 rounded-lg bg-muted p-4 text-sm">
                  Nenhum produto disponível e compatível foi encontrado no catálogo atual para este
                  pedido. Ajuste o orçamento, as restrições ou a descrição e tente de novo.
                </p>
              ) : (
                <ul className="mt-4 divide-y divide-border">
                  {plan.items.map((item) => {
                    const product = byId(item.productId);
                    const unavailableNow = !product || !isAvailable(product);
                    return (
                      <li key={item.productId} className="py-3">
                        <label className="flex cursor-pointer items-start gap-3">
                          <input
                            type="checkbox"
                            className="mt-1 size-4 shrink-0 accent-primary"
                            checked={selected.has(item.productId)}
                            aria-label={`Selecionar ${item.name}`}
                            onChange={(e) =>
                              setSelected((cur) => {
                                const next = new Set(cur);
                                if (e.target.checked) next.add(item.productId);
                                else next.delete(item.productId);
                                return next;
                              })
                            }
                          />
                          <span className="min-w-0 flex-1">
                            <span className="flex flex-wrap items-center gap-2">
                              <span className="font-semibold">{item.name}</span>
                              {item.promotional && (
                                <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-semibold text-primary">
                                  Promoção
                                </span>
                              )}
                              {unavailableNow && (
                                <span className="rounded-full bg-destructive/10 px-2 py-0.5 text-xs font-semibold text-destructive">
                                  Indisponível no catálogo atual
                                </span>
                              )}
                            </span>
                            <span className="block text-xs text-muted-foreground">
                              {[item.brand, item.unit].filter(Boolean).join(" · ")}
                              {item.stock === null
                                ? " · estoque não controlado"
                                : ` · estoque cadastrado: ${item.stock}`}
                            </span>
                            {item.reason && (
                              <span className="mt-0.5 block text-xs text-muted-foreground">
                                Por quê: {item.reason}
                              </span>
                            )}
                          </span>
                          <span className="shrink-0 text-right text-sm">
                            <span className="block text-muted-foreground">
                              {item.quantity} × {cents(item.unitPriceCents)}
                            </span>
                            <strong>{cents(item.totalCents)}</strong>
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}

              {plan.missing.length > 0 && (
                <div className="mt-4 rounded-lg border border-border p-3 text-sm">
                  <h3 className="font-semibold">Não entrou na sugestão</h3>
                  <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted-foreground">
                    {plan.missing.map((missing) => (
                      <li key={missing}>{missing}</li>
                    ))}
                  </ul>
                </div>
              )}

              {plan.warnings.length > 0 && (
                <div className="mt-4 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-sm">
                  <h3 className="flex items-center gap-2 font-semibold">
                    <AlertTriangle className="size-4" aria-hidden /> Avisos
                  </h3>
                  <ul className="mt-1 list-disc space-y-0.5 pl-5">
                    {plan.warnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                </div>
              )}

              {plan.items.length > 0 && (
                <div className="mt-5 space-y-4">
                  <p className="text-sm text-muted-foreground">
                    Selecionados:{" "}
                    <strong className="text-foreground">{selectedItems.length}</strong> · total
                    estimado pelos preços atuais:{" "}
                    <strong className="text-foreground">{cents(selectedTotalCents)}</strong>. Nada é
                    finalizado nem pago aqui: você revisa quantidades e preços no carrinho.
                  </p>

                  {!confirmingCart ? (
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        className={primaryBtn}
                        disabled={selectedItems.length === 0}
                        onClick={() => setConfirmingCart(true)}
                      >
                        <ShoppingCart className="size-4" aria-hidden /> Adicionar selecionados ao
                        carrinho
                      </button>
                    </div>
                  ) : (
                    <div
                      role="alertdialog"
                      aria-labelledby="assistente-confirmar-carrinho"
                      className="rounded-lg border border-primary/40 bg-primary/5 p-4"
                    >
                      <h3 id="assistente-confirmar-carrinho" className="font-semibold">
                        Confirmar adição ao carrinho?
                      </h3>
                      <p className="mt-1 text-sm text-muted-foreground">
                        {selectedItems.length} item(ns), total estimado de{" "}
                        {cents(selectedTotalCents)} pelos preços atuais. Item indisponível, esgotado
                        ou com opções a escolher não entra e será relatado. Nenhum pedido é criado e
                        nenhum pagamento é feito nesta etapa.
                      </p>
                      <div className="mt-3 flex flex-wrap gap-2">
                        <button type="button" className={primaryBtn} onClick={confirmAddToCart}>
                          Confirmar e adicionar
                        </button>
                        <button
                          type="button"
                          className={ghostBtn}
                          onClick={() => setConfirmingCart(false)}
                        >
                          Cancelar
                        </button>
                      </div>
                    </div>
                  )}

                  {cartReport && (
                    <div aria-live="polite" className="rounded-lg border border-border p-3 text-sm">
                      {cartReport.added.length > 0 && (
                        <p className="flex gap-2">
                          <CheckCircle2
                            className="mt-0.5 size-4 shrink-0 text-emerald-600"
                            aria-hidden
                          />
                          Adicionados ao carrinho: {cartReport.added.join("; ")}.
                        </p>
                      )}
                      {cartReport.skipped.length > 0 && (
                        <p className="mt-1 flex gap-2">
                          <AlertTriangle
                            className="mt-0.5 size-4 shrink-0 text-destructive"
                            aria-hidden
                          />
                          Não adicionados: {cartReport.skipped.join("; ")}.
                        </p>
                      )}
                      {cartReport.added.length === 0 && cartReport.skipped.length === 0 && (
                        <p>Nenhum item selecionado foi adicionado.</p>
                      )}
                    </div>
                  )}

                  <div className="rounded-lg border border-border p-4">
                    <h3 className="font-semibold">
                      {plan.goal === "lasagna"
                        ? "Salvar lista de ingredientes da lasanha"
                        : "Salvar como lista de compras"}
                    </h3>
                    <div className="mt-3 flex flex-col gap-2 sm:flex-row">
                      <label className="sr-only" htmlFor="assistente-nome-lista">
                        Nome da lista
                      </label>
                      <input
                        id="assistente-nome-lista"
                        className={inputCls}
                        maxLength={80}
                        value={listName}
                        onChange={(e) => setListName(e.target.value)}
                      />
                      <button
                        type="button"
                        className={`${ghostBtn} shrink-0`}
                        disabled={savingList || selectedItems.length === 0}
                        onClick={() => void saveList()}
                      >
                        <ListPlus className="size-4" aria-hidden />
                        {savingList ? "Salvando…" : "Salvar lista"}
                      </button>
                    </div>
                    {plan.missing.length > 0 && (
                      <label className="mt-3 flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          className="size-4 accent-primary"
                          checked={includeMissing}
                          onChange={(e) => setIncludeMissing(e.target.checked)}
                        />
                        Incluir os itens não encontrados como itens manuais da lista
                      </label>
                    )}
                    {savedListName && (
                      <p aria-live="polite" className="mt-2 text-sm">
                        Lista “{savedListName}” salva.{" "}
                        <Link to="/listas" className="font-semibold text-primary hover:underline">
                          Ver minhas listas
                        </Link>
                      </p>
                    )}
                    {plan.goal === "lasagna" && (
                      <p className="mt-2 text-sm text-muted-foreground">
                        Quer o passo a passo?{" "}
                        <Link to="/receitas" className="font-semibold text-primary hover:underline">
                          Ver receitas da loja
                        </Link>
                        .
                      </p>
                    )}
                  </div>
                </div>
              )}
            </div>
          </section>
        )}
      </main>
      <Footer />
    </>
  );
}
