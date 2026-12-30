import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loading } from "@/components/Loading";
import { formatBRL } from "@/data/products";
import { useCatalog, useEnsureProducts, useProductSearch } from "@/lib/catalog";
import {
  TYPE_LABEL,
  conditionLabels,
  describePromotion,
  errText,
  invalidateActivePromotionsCache,
  loadPromoFns,
  normalizePromotions,
  pickList,
  rec,
  str,
  num,
  type Promotion,
  type Rec,
} from "@/components/promo-ui";
import { bannerWarnings, type BannerLike } from "@/lib/ops-operation-core";

/**
 * Painel de Promoções (Fase 22) — aba "Promoções" do /admin.
 *
 * Contrato do servidor (`@/lib/promo.functions`, outro agente):
 * `listPromotionsAdmin`, `savePromotion`, `deletePromotion`,
 * `duplicatePromotion`, `setPromotionStatus`, `promotionPerformance`.
 * As funções são carregadas dinamicamente e as respostas normalizadas de
 * forma tolerante (padrão StockPanel/IntegrationsPanel). Se a migration da
 * Fase 22 ainda não foi aplicada, o painel mostra o erro real e a limitação
 * — nada é simulado; a loja segue com a promoção legada (`oldPrice`).
 *
 * Custo: o campo de custo é só uma checagem local nesta tela (alerta
 * "abaixo do custo"), nunca é enviado ao servidor nem exibido ao cliente
 * (regra de custo privado do projeto).
 */

const input = "w-full rounded-md border border-input bg-background px-3 py-2 text-sm";
const btn =
  "rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50";
const btn2 =
  "inline-flex items-center gap-1 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50";
const card = "rounded-xl border border-border bg-card p-4";

const TYPES: [string, string][] = [
  ["percent", "Percentual de desconto (%)"],
  ["fixed", "Valor fixo de desconto (R$)"],
  ["promo_price", "Preço promocional (produto)"],
  ["buy_x_pay_y", "Leve X, pague Y"],
  ["progressive_qty", "Progressivo por quantidade"],
  ["combo", "Combo (2+ produtos)"],
  ["department", "Departamento"],
  ["brand", "Marca"],
  ["flash", "Relâmpago (dias/horário)"],
  ["first_purchase", "Primeira compra"],
  ["customer_coupon", "Cupom de cliente específico"],
  ["free_shipping", "Entrega grátis"],
  ["min_order", "Pedido mínimo"],
];

/** Status gravados (promo-schemas); "agendada/expirada" é derivado da validade. */
const STATUSES: [string, string][] = [
  ["draft", "Rascunho"],
  ["active", "Ativa"],
  ["paused", "Pausada"],
  ["ended", "Encerrada"],
];
const derivedStatus = (p: Promotion): string => {
  const now = Date.now();
  if (p.status === "active" && p.startsAt && Date.parse(p.startsAt) > now) return "Agendada";
  if (p.status === "active" && p.endsAt && Date.parse(p.endsAt) <= now) return "Expirada";
  return statusLabel(p.status);
};
const statusLabel = (s: string) => STATUSES.find(([k]) => k === s)?.[1] ?? s;

type Form = {
  id?: string;
  name: string;
  description: string;
  type: string;
  status: string;
  code: string;
  discountPercent: string;
  discountAmount: string; // R$
  buyQty: string;
  payQty: string;
  promoPrice: string; // R$ (promo_price/combo)
  tiers: string; // "3:10, 5:15" = min_qty:percent
  minQty: string;
  customerId: string;
  weekdays: number[];
  startTime: string;
  endTime: string;
  minSubtotal: string; // R$
  startsAt: string; // datetime-local
  endsAt: string;
  priority: string;
  stackable: boolean;
  exclusive: boolean;
  usageLimit: string;
  usageLimitPerCustomer: string;
  firstPurchaseOnly: boolean;
  freeShipping: boolean;
  scope: "all" | "products" | "department" | "category" | "brand";
  productIds: string[];
  departmentSlugs: string[];
  categorySlugs: string[];
  brands: string[];
  bannerTitle: string;
  bannerImageUrl: string;
  bannerOrder: string;
  showInShowcase: boolean;
  conditions: string;
  /** Só checagem local (nunca enviado/exibido ao cliente). */
  costCheck: string; // R$ por unidade
  referencePrice: string; // R$ por unidade p/ preview/custo
  previewQty: string;
};

const emptyForm: Form = {
  name: "",
  description: "",
  type: "percent",
  status: "draft",
  code: "",
  discountPercent: "",
  discountAmount: "",
  buyQty: "3",
  payQty: "2",
  promoPrice: "",
  tiers: "",
  minQty: "",
  customerId: "",
  weekdays: [],
  startTime: "",
  endTime: "",
  minSubtotal: "",
  startsAt: "",
  endsAt: "",
  priority: "0",
  stackable: true,
  exclusive: false,
  usageLimit: "",
  usageLimitPerCustomer: "",
  firstPurchaseOnly: false,
  freeShipping: false,
  scope: "all",
  productIds: [],
  departmentSlugs: [],
  categorySlugs: [],
  brands: [],
  bannerTitle: "",
  bannerImageUrl: "",
  bannerOrder: "",
  showInShowcase: false,
  conditions: "",
  costCheck: "",
  referencePrice: "",
  previewQty: "1",
};

const toLocalInput = (iso?: string) => {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const reais = (cents?: number) => (cents == null ? "" : String(cents / 100).replace(".", ","));
const parseNum = (v: string): number | undefined => {
  const n = Number(v.replace(/\./g, "").replace(",", "."));
  return v.trim() && Number.isFinite(n) ? n : undefined;
};
const parseCents = (v: string): number | undefined => {
  const n = parseNum(v);
  return n == null ? undefined : Math.round(n * 100);
};

function formFromPromotion(p: Promotion): Form {
  return {
    ...emptyForm,
    id: p.id,
    name: p.name,
    description: p.description ?? "",
    type: TYPES.some(([k]) => k === p.type) ? p.type : "percent",
    status: p.status,
    code: p.code ?? "",
    discountPercent: p.discountPercent != null ? String(p.discountPercent) : "",
    discountAmount: reais(p.discountCents),
    buyQty: p.buyQty != null ? String(p.buyQty) : "3",
    payQty: p.payQty != null ? String(p.payQty) : "2",
    promoPrice: reais(p.promoPriceCents ?? p.bundlePriceCents),
    tiers: (p.tiers ?? []).map((t) => `${t.minQty}:${t.percent}`).join(", "),
    minQty: p.minQty != null ? String(p.minQty) : "",
    weekdays: p.weekdays ?? [],
    startTime: p.startTime?.slice(0, 5) ?? "",
    endTime: p.endTime?.slice(0, 5) ?? "",
    minSubtotal: reais(p.minSubtotalCents),
    startsAt: toLocalInput(p.startsAt),
    endsAt: toLocalInput(p.endsAt),
    priority: String(p.priority ?? 0),
    stackable: p.stackable,
    exclusive: p.exclusive,
    usageLimit: p.usageLimit != null ? String(p.usageLimit) : "",
    usageLimitPerCustomer: p.usageLimitPerCustomer != null ? String(p.usageLimitPerCustomer) : "",
    firstPurchaseOnly: p.firstPurchaseOnly,
    freeShipping: p.freeShipping,
    scope:
      p.scope === "categories"
        ? "category"
        : p.scope === "all" ||
            p.scope === "products" ||
            p.scope === "department" ||
            p.scope === "brand"
          ? p.scope
          : "all",
    productIds: p.productIds,
    departmentSlugs: p.departmentSlugs,
    categorySlugs: p.categorySlugs,
    brands: p.brands,
    bannerTitle: p.bannerTitle ?? "",
    bannerImageUrl: p.bannerImageUrl ?? "",
    bannerOrder: p.bannerOrder != null ? String(p.bannerOrder) : "",
    showInShowcase: p.showInShowcase,
    conditions: p.conditions ?? "",
  };
}

/** Payload strict de savePromotionSchema (snake_case, só campos conhecidos; custo NUNCA entra). */
function payloadFromForm(f: Form): Rec {
  const targets: Rec[] = [
    ...(f.scope === "products" || f.type === "combo" || f.type === "promo_price"
      ? f.productIds.map((id) => ({ target_type: "product", product_id: id }))
      : []),
    ...(f.scope === "department" || f.type === "department"
      ? f.departmentSlugs.map((slug) => ({ target_type: "department", department_slug: slug }))
      : []),
    ...(f.scope === "category"
      ? f.categorySlugs.map((slug) => ({ target_type: "category", category_slug: slug }))
      : []),
    ...(f.scope === "brand" || f.type === "brand"
      ? f.brands.map((brand) => ({ target_type: "brand", brand }))
      : []),
  ];
  const tiers = f.tiers
    .split(",")
    .map((part) => part.trim().match(/^(\d+)\s*:\s*([\d.,]+)$/))
    .filter((m): m is RegExpMatchArray => !!m)
    .map((m) => ({ min_qty: Number(m[1]), percent: Number((m[2] as string).replace(",", ".")) }));
  const out: Rec = {
    name: f.name.trim(),
    type: f.type,
    status: f.status,
    priority: parseNum(f.priority) ?? 0,
    stackable: f.exclusive ? false : f.stackable,
    exclusive: f.exclusive,
    first_purchase_only: f.firstPurchaseOnly || f.type === "first_purchase",
    timezone: "America/Sao_Paulo",
    rule: f.type === "progressive_qty" && tiers.length ? { tiers } : {},
    targets,
  };
  const put = (k: string, v: unknown) => {
    if (v !== undefined && v !== null && v !== "") out[k] = v;
  };
  put("id", f.id);
  put("description", f.description.trim() || undefined);
  put("coupon_code", f.code.trim().toUpperCase() || undefined);
  if (f.type === "customer_coupon") put("customer_id", f.customerId.trim() || undefined);
  if (f.type !== "free_shipping") {
    put("discount_percent", parseNum(f.discountPercent));
    put("discount_cents", parseCents(f.discountAmount));
  }
  if (f.type === "promo_price" || f.type === "combo")
    put("promo_price_cents", parseCents(f.promoPrice));
  if (f.type === "buy_x_pay_y") {
    put("buy_qty", parseNum(f.buyQty));
    put("pay_qty", parseNum(f.payQty));
  }
  put("min_qty", parseNum(f.minQty));
  put("min_subtotal_cents", parseCents(f.minSubtotal));
  put("starts_at", f.startsAt ? new Date(f.startsAt).toISOString() : undefined);
  put("ends_at", f.endsAt ? new Date(f.endsAt).toISOString() : undefined);
  if (f.weekdays.length) out["active_weekdays"] = [...f.weekdays].sort();
  put("start_time", f.startTime || undefined);
  put("end_time", f.endTime || undefined);
  put("usage_limit_total", parseNum(f.usageLimit));
  put("usage_limit_per_customer", parseNum(f.usageLimitPerCustomer));
  return out;
}

/** Prévia local simplificada (o servidor confirma no fechamento). */
function localPreview(f: Form, unitPrice: number, qty: number) {
  const subtotal = unitPrice * qty;
  let discount = 0;
  const pct = parseNum(f.discountPercent) ?? 0;
  const fixed = parseNum(f.discountAmount) ?? 0;
  if (f.type === "buy_x_pay_y") {
    const buy = Math.max(1, parseNum(f.buyQty) ?? 1);
    const pay = Math.min(buy, parseNum(f.payQty) ?? buy);
    discount = Math.floor(qty / buy) * (buy - pay) * unitPrice;
  } else if (f.type === "promo_price") {
    const promo = parseNum(f.promoPrice);
    if (promo != null) discount = Math.max(0, (unitPrice - promo) * qty);
  } else if (f.type === "combo") {
    const bundle = parseNum(f.promoPrice);
    if (bundle != null) discount = Math.max(0, subtotal - bundle);
  } else if (f.type === "progressive_qty") {
    const tiers = f.tiers
      .split(",")
      .map((part) => part.trim().match(/^(\d+)\s*:\s*([\d.,]+)$/))
      .filter((m): m is RegExpMatchArray => !!m)
      .map((m) => ({ min: Number(m[1]), pct: Number((m[2] as string).replace(",", ".")) }))
      .filter((t) => qty >= t.min)
      .sort((a, b) => b.pct - a.pct);
    discount = tiers.length
      ? (subtotal * (tiers[0]?.pct ?? 0)) / 100
      : pct > 0 && qty >= (parseNum(f.minQty) ?? 1)
        ? (subtotal * pct) / 100
        : 0;
  } else if (f.type !== "free_shipping") {
    discount = pct > 0 ? (subtotal * pct) / 100 : Math.min(fixed, subtotal);
  }
  const minSub = parseNum(f.minSubtotal);
  const belowMinimum = minSub != null && subtotal < minSub;
  return {
    subtotal,
    discount: belowMinimum ? 0 : discount,
    belowMinimum,
    freeShipping: f.type === "free_shipping",
  };
}

type PerfRow = {
  id: string;
  name: string;
  uses?: number | undefined;
  orders?: number | undefined;
  revenueCents?: number | undefined;
  discountCents?: number | undefined;
  released?: number | undefined;
  customers?: number | undefined;
  lastRedeemedAt?: string | undefined;
};
function normalizePerformance(raw: unknown, fallbackName: string): PerfRow {
  const r = rec(raw);
  return {
    id: str(r["promotion_id"]) ?? str(r["promotionId"]) ?? "",
    name: fallbackName,
    uses: num(r["redemptions"]) ?? num(r["uses"]) ?? num(r["usage_count"]),
    orders: num(r["orders"]) ?? num(r["order_count"]),
    released: num(r["released"]),
    customers: num(r["customers"]),
    revenueCents: num(r["revenue_cents"]) ?? num(r["revenueCents"]),
    discountCents: num(r["discount_cents"]) ?? num(r["discountCents"]),
    lastRedeemedAt: str(r["last_redeemed_at"]),
  };
}

export function PromotionsPanel() {
  const qc = useQueryClient();
  const { products, categories } = useCatalog();
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [form, setForm] = useState<Form>(emptyForm);
  const [filter, setFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [productSearch, setProductSearch] = useState("");
  // Fase 37: seletor busca paginado no servidor; selecionados hidratam por IDs.
  useEnsureProducts(form.productIds);
  const searchedProducts = useProductSearch(productSearch, 60);
  const pickerProducts =
    productSearch.trim().length >= 2
      ? searchedProducts
      : products.filter(
          (p) => !productSearch || p.name.toLowerCase().includes(productSearch.toLowerCase()),
        );
  const [preview, setPreview] = useState<string | null>(null);
  const [simProductId, setSimProductId] = useState("");
  const [simSearch, setSimSearch] = useState("");
  const [simQty, setSimQty] = useState("1");
  const [simCoupon, setSimCoupon] = useState("");
  const [simCep, setSimCep] = useState("");
  const [simResult, setSimResult] = useState<string | null>(null);
  const [simBusy, setSimBusy] = useState(false);
  const simSearched = useProductSearch(simSearch, 20);
  const bannersQuery = useQuery({
    queryKey: ["admin", "promotion-banners"],
    queryFn: async (): Promise<BannerLike[]> => {
      const fns = await loadPromoFns();
      const rows: BannerLike[] = [];
      for (const name of ["listPromotionBanners", "listPromotionShowcases"]) {
        if (!fns[name]) continue;
        const raw = rec(await fns[name]({ data: {} }));
        for (const item of pickList(raw, ["items", "banners", "showcases", "data"])) {
          const r = rec(item);
          rows.push({
            id: str(r["id"]),
            title: str(r["title"]) ?? str(r["campaign"]),
            campaign: str(r["campaign"]),
            promotion_id: str(r["promotion_id"]),
            active: r["active"] !== false,
            starts_at: str(r["starts_at"]),
            ends_at: str(r["ends_at"]),
          });
        }
      }
      return rows;
    },
    retry: false,
  });
  const [perfFor, setPerfFor] = useState<string | null>(null);

  const list = useQuery({
    queryKey: ["admin", "promotions"],
    queryFn: async () => {
      const fns = await loadPromoFns();
      if (!fns["listPromotionsAdmin"])
        throw new Error("listPromotionsAdmin ainda não disponível no servidor.");
      return normalizePromotions(await fns["listPromotionsAdmin"]({ data: {} }));
    },
    retry: false,
  });

  const call = async (name: string, data: Rec) => {
    const fns = await loadPromoFns();
    if (!fns[name]) throw new Error(`${name} ainda não disponível no servidor.`);
    return fns[name]({ data });
  };

  const [perf, setPerf] = useState<Record<string, PerfRow | string>>({});
  const loadPerformance = async (p: Promotion) => {
    setPerfFor(perfFor === p.id ? null : p.id);
    if (perf[p.id]) return;
    try {
      const row = normalizePerformance(await call("getPromotionPerformance", { id: p.id }), p.name);
      setPerf((cur) => ({ ...cur, [p.id]: { ...row, id: p.id } }));
    } catch (e) {
      setPerf((cur) => ({ ...cur, [p.id]: errText(e) }));
    }
  };

  const refresh = () => {
    invalidateActivePromotionsCache();
    void qc.invalidateQueries({ queryKey: ["admin", "promotions"] });
  };
  const done = (text: string) => (setNotice({ kind: "ok", text }), refresh());
  const fail = (e: unknown) => setNotice({ kind: "err", text: errText(e) });

  const save = useMutation({
    mutationFn: async () => {
      const res = rec(await call("savePromotion", payloadFromForm(form)));
      const promotionId = str(res["id"]) ?? str(rec(res["promotion"])["id"]) ?? form.id;
      let bannerNote = "";
      if (form.bannerTitle.trim() || form.showInShowcase) {
        const fns = await loadPromoFns();
        const media: Rec = {
          ...(promotionId ? { promotion_id: promotionId } : {}),
          campaign: form.name.trim(),
          title: form.bannerTitle.trim() || form.name.trim(),
          ...(form.bannerImageUrl.trim() ? { image_url: form.bannerImageUrl.trim() } : {}),
          sort_order: parseNum(form.bannerOrder) ?? 0,
          active: form.showInShowcase,
          ...(form.startsAt ? { starts_at: new Date(form.startsAt).toISOString() } : {}),
          ...(form.endsAt ? { ends_at: new Date(form.endsAt).toISOString() } : {}),
          timezone: "America/Sao_Paulo",
        };
        const fnName = form.showInShowcase ? "savePromotionShowcase" : "savePromotionBanner";
        if (fns[fnName]) {
          await fns[fnName]({ data: media });
          bannerNote = " Banner/vitrine salvo.";
        } else {
          bannerNote = ` Atenção: ${fnName} ainda não existe no servidor, banner/vitrine NÃO foi salvo.`;
        }
      }
      return bannerNote;
    },
    onSuccess: (bannerNote) => {
      done((form.id ? "Promoção salva no servidor." : "Promoção criada no servidor.") + bannerNote);
      setForm(emptyForm);
    },
    onError: fail,
  });
  const act = useMutation({
    mutationFn: ({ name, data }: { name: string; data: Rec; ok: string }) => call(name, data),
    onSuccess: (_r, v) => done(v.ok),
    onError: fail,
  });

  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm((f) => ({ ...f, [k]: v }));
  const toggleIn = (k: "productIds" | "departmentSlugs" | "categorySlugs" | "brands", v: string) =>
    setForm((f) => ({ ...f, [k]: f[k].includes(v) ? f[k].filter((x) => x !== v) : [...f[k], v] }));

  const selectedProducts = useMemo(
    () => products.filter((p) => form.productIds.includes(p.id)),
    [products, form.productIds],
  );
  const referencePrice =
    parseNum(form.referencePrice) ??
    (selectedProducts.length ? Math.min(...selectedProducts.map((p) => p.price)) : undefined) ??
    products[0]?.price ??
    0;
  const previewQty = Math.max(1, Math.floor(parseNum(form.previewQty) ?? 1));
  const local = localPreview(form, referencePrice, previewQty);
  const cost = parseNum(form.costCheck);
  const finalUnit =
    previewQty > 0 ? (local.subtotal - local.discount) / previewQty : referencePrice;
  const belowCost = cost != null && finalUnit < cost;

  useEffect(() => setPreview(null), [form]);

  async function runPreview() {
    const lines = (selectedProducts.length ? selectedProducts : products.slice(0, 1)).map((p) => ({
      productId: p.id,
      categoryId: p.details?.subcategory,
      department: p.category,
      brand: p.brand,
      qty: previewQty,
      unitPriceCents: Math.round((form.referencePrice ? referencePrice : p.price) * 100),
    }));
    try {
      const core = (await import("../../lib/promo-core")) as Rec;
      const evaluate = core["evaluatePromotions"];
      if (typeof evaluate !== "function") throw new Error("evaluatePromotions indisponível");
      const pct = parseNum(form.discountPercent);
      const draft: Rec = {
        id: form.id ?? "preview",
        name: form.name.trim() || "Prévia",
        type: form.type,
        couponCode: form.code.trim().toUpperCase() || undefined,
        percentBps: pct != null ? Math.round(pct * 100) : undefined,
        amountCents: parseCents(form.discountAmount),
        promoPriceCents: parseCents(form.promoPrice),
        buyQty: parseNum(form.buyQty),
        payQty: parseNum(form.payQty),
        tiers: form.tiers
          .split(",")
          .map((part) => part.trim().match(/^(\d+)\s*:\s*([\d.,]+)$/))
          .filter((m): m is RegExpMatchArray => !!m)
          .map((m) => ({
            minQty: Number(m[1]),
            percentBps: Math.round(Number((m[2] as string).replace(",", ".")) * 100),
          })),
        comboProductIds: form.type === "combo" ? form.productIds : undefined,
        comboPriceCents: form.type === "combo" ? parseCents(form.promoPrice) : undefined,
        department: form.departmentSlugs[0],
        brand: form.brands[0],
        productIds: form.productIds.length ? form.productIds : undefined,
        categoryIds: form.categorySlugs.length ? form.categorySlugs : undefined,
        startsAt: form.startsAt
          ? new Date(form.startsAt).toISOString()
          : new Date(Date.now() - 60_000).toISOString(),
        endsAt: form.endsAt
          ? new Date(form.endsAt).toISOString()
          : new Date(Date.now() + 30 * 86_400_000).toISOString(),
        weekdays: form.weekdays.length ? form.weekdays : undefined,
        startTime: form.startTime || undefined,
        endTime: form.endTime || undefined,
        timezone: "America/Sao_Paulo",
        usageLimit: parseNum(form.usageLimit),
        perCustomerLimit: parseNum(form.usageLimitPerCustomer),
        minQty: parseNum(form.minQty),
        minOrderCents: parseCents(form.minSubtotal),
        audience:
          form.firstPurchaseOnly || form.type === "first_purchase" ? "first_purchase" : "all",
        priority: parseNum(form.priority) ?? 0,
        stackable: form.exclusive ? false : form.stackable,
        active: true,
      };
      const result = rec(
        evaluate({
          promotions: [draft],
          lines,
          couponCode: form.code.trim().toUpperCase() || undefined,
          isFirstPurchase: true,
        }),
      );
      const discountCents =
        num(result["discountCents"]) ??
        num(result["discount_cents"]) ??
        num(result["totalDiscountCents"]);
      const shippingCents =
        num(result["shippingDiscountCents"]) ?? num(result["shipping_discount_cents"]);
      setPreview(
        `Prévia do núcleo (promo-core): desconto de ${formatBRL((discountCents ?? 0) / 100)}` +
          (shippingCents ? ` + entrega −${formatBRL(shippingCents / 100)}` : "") +
          ` sobre ${formatBRL(local.subtotal)}. O servidor confirma no fechamento.`,
      );
    } catch {
      setPreview(
        `Prévia local simplificada (promo-core indisponível nesta tela): subtotal ${formatBRL(local.subtotal)}, ` +
          `desconto estimado ${formatBRL(local.discount)}${local.freeShipping ? " + entrega grátis" : ""}` +
          `${local.belowMinimum ? " — abaixo do pedido mínimo, desconto não aplica" : ""}. ` +
          `Total estimado ${formatBRL(local.subtotal - local.discount)} (sem entrega). O servidor confirma no fechamento.`,
      );
    }
  }

  /**
   * Etapa 16 — simulador com o MESMO cálculo da revisão do checkout:
   * estimatePromotions/validateCoupon no servidor (preço do banco,
   * promoções ativas salvas + cupom + frete pelo CEP). Rascunho ainda
   * não salvo não entra — a prévia do formulário abaixo cobre isso.
   */
  async function runSimulator() {
    const product =
      products.find((p) => p.id === simProductId) ?? simSearched[0] ?? selectedProducts[0];
    if (!product) {
      setSimResult("Escolha um produto real do catálogo para simular.");
      return;
    }
    setSimBusy(true);
    try {
      const fns = await loadPromoFns();
      const fn = fns["estimatePromotions"] ?? fns["validateCoupon"];
      if (!fn) throw new Error("Estimativa de promoções indisponível no servidor.");
      const qty = Math.max(1, Math.floor(parseNum(simQty) ?? 1));
      const raw = rec(
        await fn({
          data: {
            ...(simCoupon.trim() ? { couponCode: simCoupon.trim().toUpperCase() } : {}),
            items: [{ productId: product.id, quantity: qty }],
            ...(simCep.replace(/\D/g, "").length === 8 ? { cep: simCep } : {}),
          },
        }),
      );
      if (raw["ok"] === false) {
        setSimResult(
          `Servidor recusou: ${str(raw["message"]) ?? str(raw["error"]) ?? "cupom não aplicável a este carrinho."}`,
        );
        return;
      }
      const applied = pickList(raw["applied"], ["applied", "items"])
        .map((a) => {
          const r = rec(a);
          const cents = num(r["discountCents"]) ?? num(r["discount_cents"]) ?? 0;
          return `${str(r["name"]) ?? "Promoção"} −${formatBRL(cents / 100)}`;
        })
        .join(" · ");
      const fee = num(raw["deliveryFeeCents"]) ?? num(raw["delivery_fee_cents"]);
      setSimResult(
        `${product.name} × ${qty}: subtotal ${formatBRL((num(raw["subtotalCents"]) ?? 0) / 100)}` +
          ` · desconto mercadoria −${formatBRL((num(raw["merchandiseDiscountCents"]) ?? num(raw["discountCents"]) ?? 0) / 100)}` +
          (fee != null
            ? ` · frete ${formatBRL(fee / 100)} −${formatBRL((num(raw["shippingDiscountCents"]) ?? 0) / 100)} de entrega grátis`
            : " · sem CEP, frete não cotado") +
          ` · total ${formatBRL((num(raw["totalCents"]) ?? 0) / 100)}` +
          (applied ? ` · aplicadas: ${applied}` : " · nenhuma promoção aplicada") +
          ". Mesmo cálculo da revisão; o fechamento reconfirma.",
      );
    } catch (e) {
      setSimResult(`Não foi possível simular: ${errText(e)}`);
    } finally {
      setSimBusy(false);
    }
  }

  const promotions = (list.data ?? []).filter(
    (p) =>
      (filter === "all" || p.status === filter) &&
      (!search || `${p.name} ${p.code ?? ""}`.toLowerCase().includes(search.toLowerCase())),
  );
  const unavailable = list.isError;

  const field = (label: string, node: React.ReactNode, hint?: string) => (
    <label className="block text-xs font-medium">
      {label}
      <span className="mt-1 block">{node}</span>
      {hint && <span className="mt-0.5 block font-normal text-muted-foreground">{hint}</span>}
    </label>
  );
  const text = (k: keyof Form, props: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <input
      className={input}
      value={String(form[k] ?? "")}
      onChange={(e) => set(k, e.target.value as never)}
      {...props}
    />
  );
  const check = (k: keyof Form, label: string) => (
    <label className="flex items-center gap-2 text-sm">
      <input
        type="checkbox"
        checked={Boolean(form[k])}
        onChange={(e) => set(k, e.target.checked as never)}
      />
      {label}
    </label>
  );

  return (
    <div className="space-y-4">
      <div>
        <h2 className="font-semibold">Promoções e cupons</h2>
        <p className="text-sm text-muted-foreground">
          Desconto é sempre recalculado e confirmado no servidor no fechamento do pedido; o cliente
          vê condições e validade reais, sem contador nem escassez inventada.
        </p>
      </div>

      {notice && (
        <p
          role="alert"
          className={`rounded-md border p-3 text-sm ${
            notice.kind === "ok"
              ? "border-primary/40 bg-accent text-accent-foreground"
              : "border-destructive/40 bg-destructive/10 text-destructive"
          }`}
        >
          {notice.text}
        </p>
      )}

      {list.isLoading && (
        <Loading label="Carregando promoções..." className="justify-center py-10" />
      )}

      {unavailable && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          <strong>Promoções indisponíveis neste ambiente.</strong> Erro real do servidor:{" "}
          {errText(list.error)} Enquanto a migration/servidor da Fase 22 não estiver aplicado e
          homologado, nenhuma promoção nova pode ser salva aqui; a loja continua exibindo apenas a
          promoção legada (preço “de”/oldPrice) e nenhum cupom é aceito.
          <button type="button" className={`${btn2} ml-3`} onClick={() => void list.refetch()}>
            Tentar de novo
          </button>
        </div>
      )}

      {(() => {
        const warnings = bannerWarnings(bannersQuery.data ?? [], list.data ?? [], new Date());
        return warnings.length ? (
          <div
            role="alert"
            className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
          >
            <strong>Banner/vitrine para revisar:</strong>
            <ul className="mt-1 list-disc pl-5">
              {warnings.map((w, i) => (
                <li key={i}>{w.message} Desative o banner ou reative a oferta.</li>
              ))}
            </ul>
          </div>
        ) : null;
      })()}

      <section className={card} aria-label="Simulador de promoção, cupom e frete">
        <h3 className="font-semibold">Simulador (mesmo cálculo da revisão do checkout)</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          Produto real, promoções já salvas/ativas, cupom e frete pelo CEP — calculado no servidor
          como na revisão. Rascunho não salvo fica na prévia do formulário abaixo.
        </p>
        <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <label className="text-xs font-medium">
            Buscar produto
            <input
              className={`${input} mt-1`}
              value={simSearch}
              onChange={(e) => setSimSearch(e.target.value)}
              placeholder="Nome do produto"
            />
          </label>
          <label className="text-xs font-medium">
            Produto
            <select
              className={`${input} mt-1`}
              value={simProductId}
              onChange={(e) => setSimProductId(e.target.value)}
              aria-label="Produto da simulação"
            >
              <option value="">Primeiro da busca/seleção</option>
              {(simSearch.trim().length >= 2 ? simSearched : products.slice(0, 50)).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} — {formatBRL(p.price)}
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs font-medium">
            Quantidade
            <input
              className={`${input} mt-1`}
              inputMode="numeric"
              value={simQty}
              onChange={(e) => setSimQty(e.target.value)}
            />
          </label>
          <label className="text-xs font-medium">
            Cupom (opcional)
            <input
              className={`${input} mt-1`}
              value={simCoupon}
              onChange={(e) => setSimCoupon(e.target.value)}
              placeholder="Ex.: BEMVINDO10"
            />
          </label>
          <label className="text-xs font-medium">
            CEP p/ frete (opcional)
            <input
              className={`${input} mt-1`}
              inputMode="numeric"
              value={simCep}
              onChange={(e) => setSimCep(e.target.value)}
              placeholder="00000-000"
            />
          </label>
        </div>
        <button
          type="button"
          className={`${btn} mt-3`}
          disabled={simBusy}
          onClick={() => void runSimulator()}
        >
          {simBusy ? "Simulando no servidor…" : "Simular promo/cupom/frete"}
        </button>
        {simResult && (
          <p role="status" className="mt-2 text-sm">
            {simResult}
          </p>
        )}
      </section>

      {list.isSuccess && (
        <section className={card} aria-label="Promoções cadastradas">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <h3 className="font-semibold">Cadastradas ({list.data.length})</h3>
            <input
              className={`${input} ml-auto w-48`}
              placeholder="Buscar nome ou cupom"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <select
              className={`${input} w-40`}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            >
              <option value="all">Todos os status</option>
              {STATUSES.map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>
          </div>
          {promotions.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nenhuma promoção neste filtro.</p>
          ) : (
            <ul className="divide-y divide-border">
              {promotions.map((p) => (
                <li key={p.id} className="py-3">
                  <div className="flex flex-wrap items-baseline gap-2">
                    <strong className="text-sm">{p.name}</strong>
                    <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-semibold">
                      {derivedStatus(p)}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {TYPE_LABEL[p.type] ?? p.type} · {describePromotion(p)}
                    </span>
                  </div>
                  {conditionLabels(p).length > 0 && (
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {conditionLabels(p).join(" · ")}
                    </p>
                  )}
                  {(p.bannerTitle || p.showInShowcase) && (
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      Vitrine/banner: {p.bannerTitle ?? p.name}
                      {p.bannerOrder != null ? ` · ordem ${p.bannerOrder}` : ""}
                      {p.bannerImageUrl ? " · com imagem" : ""}
                    </p>
                  )}
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      className={btn2}
                      onClick={() => setForm(formFromPromotion(p))}
                    >
                      Editar
                    </button>
                    <button
                      type="button"
                      className={btn2}
                      disabled={act.isPending}
                      onClick={() =>
                        act.mutate({
                          name: "duplicatePromotion",
                          data: { id: p.id },
                          ok: "Promoção duplicada (confira status e validade da cópia).",
                        })
                      }
                    >
                      Duplicar
                    </button>
                    {p.status !== "active" && (
                      <button
                        type="button"
                        className={btn2}
                        disabled={act.isPending}
                        onClick={() =>
                          act.mutate({
                            name: "setPromotionStatus",
                            data: { id: p.id, status: "active" },
                            ok: "Promoção ativada.",
                          })
                        }
                      >
                        Ativar
                      </button>
                    )}
                    {p.status === "active" && (
                      <button
                        type="button"
                        className={btn2}
                        disabled={act.isPending}
                        onClick={() =>
                          act.mutate({
                            name: "setPromotionStatus",
                            data: { id: p.id, status: "paused" },
                            ok: "Promoção pausada.",
                          })
                        }
                      >
                        Pausar
                      </button>
                    )}
                    {derivedStatus(p) !== "Agendada" && p.status !== "active" && (
                      <button
                        type="button"
                        className={btn2}
                        disabled={
                          act.isPending || !p.startsAt || Date.parse(p.startsAt) <= Date.now()
                        }
                        title={
                          p.startsAt && Date.parse(p.startsAt) > Date.now()
                            ? "Ativa agora; só passa a valer na data de início"
                            : "Defina uma data de início futura editando a promoção"
                        }
                        onClick={() =>
                          act.mutate({
                            name: "setPromotionStatus",
                            data: { id: p.id, status: "active" },
                            ok: "Promoção agendada: ativa, valendo a partir da data de início.",
                          })
                        }
                      >
                        Agendar
                      </button>
                    )}
                    {p.status !== "ended" && (
                      <button
                        type="button"
                        className={btn2}
                        disabled={act.isPending}
                        onClick={() =>
                          act.mutate({
                            name: "setPromotionStatus",
                            data: { id: p.id, status: "ended" },
                            ok: "Promoção encerrada.",
                          })
                        }
                      >
                        Encerrar
                      </button>
                    )}
                    <button type="button" className={btn2} onClick={() => void loadPerformance(p)}>
                      Desempenho
                    </button>
                    <button
                      type="button"
                      className={`${btn2} text-destructive`}
                      disabled={act.isPending}
                      onClick={() => {
                        if (
                          window.confirm(
                            `Excluir a promoção "${p.name}"? Prefira Encerrar se ela já foi usada.`,
                          )
                        )
                          act.mutate({
                            name: "deletePromotion",
                            data: { id: p.id },
                            ok: "Promoção excluída.",
                          });
                      }}
                    >
                      Excluir
                    </button>
                  </div>
                  {perfFor === p.id && (
                    <p className="mt-2 rounded-md bg-muted p-2 text-xs">
                      {typeof perf[p.id] === "string"
                        ? `Desempenho indisponível: ${perf[p.id] as string}`
                        : perf[p.id]
                          ? (() => {
                              const row = perf[p.id] as PerfRow;
                              return `Usos: ${row.uses ?? "—"} · Pedidos: ${row.orders ?? "—"} · Clientes: ${row.customers ?? "—"} · Liberados (cancelamento): ${row.released ?? "—"} · Desconto concedido: ${row.discountCents != null ? formatBRL(row.discountCents / 100) : "—"}${row.lastRedeemedAt ? ` · Último uso: ${new Date(row.lastRedeemedAt).toLocaleDateString("pt-BR")}` : ""}`;
                            })()
                          : "Carregando desempenho…"}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      <section className={card} aria-label="Nova promoção">
        <h3 className="mb-3 font-semibold">{form.id ? "Editar promoção" : "Nova promoção"}</h3>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {field("Nome *", text("name", { maxLength: 120 }))}
          {field(
            "Tipo",
            <select
              className={input}
              value={form.type}
              onChange={(e) => set("type", e.target.value)}
            >
              {TYPES.map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>,
          )}
          {field(
            "Status",
            <select
              className={input}
              value={form.status}
              onChange={(e) => set("status", e.target.value)}
            >
              {STATUSES.map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>,
            "Agendar = status Ativa com início futuro; encerrada não volta a valer sozinha.",
          )}
          {field("Descrição (cliente)", text("description", { maxLength: 300 }))}
          {field(
            "Cupom (vazio = automática)",
            text("code", { maxLength: 40, placeholder: "EX.: BEMVINDO10" }),
            "Com código, só vale para quem digitar o cupom.",
          )}
          {[
            "percent",
            "department",
            "brand",
            "flash",
            "first_purchase",
            "customer_coupon",
            "min_order",
            "combo",
            "progressive_qty",
          ].includes(form.type) &&
            field(
              "Desconto (%)",
              text("discountPercent", { inputMode: "decimal", placeholder: "10" }),
            )}
          {[
            "fixed",
            "department",
            "brand",
            "flash",
            "first_purchase",
            "customer_coupon",
            "min_order",
            "combo",
          ].includes(form.type) &&
            field(
              "Desconto (R$)",
              text("discountAmount", { inputMode: "decimal", placeholder: "15,00" }),
            )}
          {form.type === "buy_x_pay_y" && (
            <>
              {field("Leve (qtd)", text("buyQty", { inputMode: "numeric" }))}
              {field(
                "Pague (qtd)",
                text("payQty", { inputMode: "numeric" }),
                "Deve ser menor que “Leve”.",
              )}
            </>
          )}
          {(form.type === "promo_price" || form.type === "combo") &&
            field(
              form.type === "combo" ? "Preço do combo (R$)" : "Preço promocional (R$)",
              text("promoPrice", { inputMode: "decimal" }),
              form.type === "combo"
                ? "Ou informe %/R$ de desconto acima."
                : "Exige produto alvo abaixo.",
            )}
          {form.type === "progressive_qty" &&
            field(
              "Faixas (qtd:% , …)",
              text("tiers", { placeholder: "3:10, 5:15" }),
              "Ex.: 3:10 = 10% a partir de 3 un. Sem faixas, use % + qtd mínima.",
            )}
          {form.type === "customer_coupon" &&
            field(
              "ID do cliente (UUID)",
              text("customerId", { placeholder: "profiles.id" }),
              "Cupom exclusivo deste cliente; exige código acima.",
            )}
          {field("Qtd mínima (opcional)", text("minQty", { inputMode: "numeric" }))}
          {field("Pedido mínimo (R$, opcional)", text("minSubtotal", { inputMode: "decimal" }))}
          {field("Início (validade)", text("startsAt", { type: "datetime-local" }))}
          {field(
            "Fim (validade)",
            text("endsAt", { type: "datetime-local" }),
            "Sem fim = vale até ser pausada/encerrada.",
          )}
          {field(
            "Prioridade",
            text("priority", { inputMode: "numeric" }),
            "Maior prioridade aplica primeiro quando não acumula.",
          )}
          {field("Limite total de usos (opcional)", text("usageLimit", { inputMode: "numeric" }))}
          {field(
            "Limite por cliente (opcional)",
            text("usageLimitPerCustomer", { inputMode: "numeric" }),
          )}
          {field(
            "Escopo",
            <select
              className={input}
              value={form.scope}
              onChange={(e) => set("scope", e.target.value as Form["scope"])}
            >
              <option value="all">Toda a loja</option>
              <option value="products">Produtos selecionados</option>
              <option value="department">Departamentos</option>
              <option value="category">Categorias (subcategoria)</option>
              <option value="brand">Marcas</option>
            </select>,
          )}
          {field("Condições (texto ao cliente, opcional)", text("conditions", { maxLength: 300 }))}
        </div>

        {(form.scope === "products" || form.type === "combo" || form.type === "promo_price") && (
          <div className="mt-3">
            <label className="sr-only" htmlFor="busca-produto-promo">
              Buscar produto participante
            </label>
            <input
              id="busca-produto-promo"
              type="search"
              className={`${input} mb-2 max-w-sm`}
              placeholder="Buscar produto participante"
              value={productSearch}
              onChange={(e) => setProductSearch(e.target.value)}
            />
            <div className="grid max-h-48 gap-1 overflow-y-auto rounded-md border border-border p-2 sm:grid-cols-2 lg:grid-cols-3">
              {pickerProducts.slice(0, 120).map((p) => (
                <label key={p.id} className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={form.productIds.includes(p.id)}
                    onChange={() => toggleIn("productIds", p.id)}
                  />
                  <span className="truncate">
                    {p.name} · {formatBRL(p.price)}
                  </span>
                </label>
              ))}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {form.productIds.length} produto(s) selecionado(s).
            </p>
          </div>
        )}
        {(form.scope === "department" || form.type === "department") && (
          <div className="mt-3 flex flex-wrap gap-3" aria-label="Departamentos participantes">
            {categories.map((c) => (
              <label key={c.slug} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={form.departmentSlugs.includes(c.slug)}
                  onChange={() => toggleIn("departmentSlugs", c.slug)}
                />
                {c.name}
              </label>
            ))}
          </div>
        )}
        {form.scope === "category" && (
          <div className="mt-3 flex flex-wrap gap-3" aria-label="Categorias participantes">
            {[...new Set(products.map((x) => x.details?.subcategory).filter(Boolean))]
              .sort()
              .map((slug) => (
                <label key={slug} className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={form.categorySlugs.includes(slug as string)}
                    onChange={() => toggleIn("categorySlugs", slug as string)}
                  />
                  {slug}
                </label>
              ))}
          </div>
        )}
        {(form.scope === "brand" || form.type === "brand") && (
          <div className="mt-3 flex flex-wrap gap-3" aria-label="Marcas participantes">
            {[...new Set(products.map((x) => x.brand).filter(Boolean))].sort().map((brand) => (
              <label key={brand} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={form.brands.includes(brand)}
                  onChange={() => toggleIn("brands", brand)}
                />
                {brand}
              </label>
            ))}
          </div>
        )}
        <fieldset className="mt-4 rounded-md border border-border p-3">
          <legend className="px-1 text-xs font-semibold">
            Janela semanal/diária (relâmpago; vazio = sempre)
          </legend>
          <div className="flex flex-wrap items-center gap-3">
            {["dom", "seg", "ter", "qua", "qui", "sex", "sáb"].map((d, i) => (
              <label key={d} className="flex items-center gap-1.5 text-sm">
                <input
                  type="checkbox"
                  checked={form.weekdays.includes(i)}
                  onChange={() =>
                    set(
                      "weekdays",
                      form.weekdays.includes(i)
                        ? form.weekdays.filter((x) => x !== i)
                        : [...form.weekdays, i],
                    )
                  }
                />
                {d}
              </label>
            ))}
            <label className="text-xs font-medium">
              Das{" "}
              <input
                type="time"
                className={`${input} ml-1 w-32`}
                value={form.startTime}
                onChange={(e) => set("startTime", e.target.value)}
              />
            </label>
            <label className="text-xs font-medium">
              Às{" "}
              <input
                type="time"
                className={`${input} ml-1 w-32`}
                value={form.endTime}
                onChange={(e) => set("endTime", e.target.value)}
              />
            </label>
          </div>
        </fieldset>

        <div className="mt-4 flex flex-wrap gap-4">
          {check("stackable", "Acumula com outras promoções")}
          {check("exclusive", "Exclusiva (não acumula)")}
          {check("firstPurchaseOnly", "Só primeira compra")}
          {form.type === "free_shipping" && (
            <span className="text-sm text-muted-foreground">
              Entrega grátis: desconto é o frete (teto opcional em “Desconto máximo”).
            </span>
          )}
        </div>

        <fieldset className="mt-4 rounded-md border border-border p-3">
          <legend className="px-1 text-xs font-semibold">Banner / vitrine da campanha</legend>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {field("Título do banner", text("bannerTitle", { maxLength: 120 }))}
            {field("Imagem (URL)", text("bannerImageUrl", { placeholder: "https://…" }))}
            {field("Ordem na vitrine", text("bannerOrder", { inputMode: "numeric" }))}
            <div className="flex items-end pb-1">
              {check("showInShowcase", "Mostrar na vitrine/home")}
            </div>
          </div>
          {form.bannerImageUrl && (
            <img
              src={form.bannerImageUrl}
              alt="Prévia do banner"
              className="mt-2 max-h-32 rounded-md object-cover"
            />
          )}
        </fieldset>

        <fieldset className="mt-4 rounded-md border border-border p-3">
          <legend className="px-1 text-xs font-semibold">
            Prévia e checagem de custo (só admin)
          </legend>
          <div className="grid gap-3 sm:grid-cols-3">
            {field(
              "Preço de referência/un. (R$)",
              text("referencePrice", {
                inputMode: "decimal",
                placeholder: String(referencePrice).replace(".", ","),
              }),
              selectedProducts.length
                ? "Padrão: menor preço dos selecionados."
                : "Padrão: primeiro produto do catálogo.",
            )}
            {field("Quantidade na prévia", text("previewQty", { inputMode: "numeric" }))}
            {field(
              "Custo/un. p/ checagem (R$, opcional)",
              text("costCheck", { inputMode: "decimal" }),
              "Só nesta tela: não é salvo, não vai ao servidor e nunca aparece para o cliente.",
            )}
          </div>
          <p className="mt-2 text-sm">
            Subtotal {formatBRL(local.subtotal)} · desconto estimado {formatBRL(local.discount)}
            {local.freeShipping ? " + entrega grátis" : ""} · preço final/un. ≈{" "}
            {formatBRL(finalUnit)}
            {local.belowMinimum && " · abaixo do pedido mínimo (não aplica)"}
          </p>
          {belowCost && (
            <p
              role="alert"
              className="mt-2 rounded-md border border-destructive/40 bg-destructive/10 p-2 text-sm font-semibold text-destructive"
            >
              ⚠ Abaixo do custo: preço final estimado de {formatBRL(finalUnit)}/un. é menor que o
              custo informado de {formatBRL(cost as number)}/un. (alerta só do admin).
            </p>
          )}
          <button type="button" className={`${btn2} mt-2`} onClick={() => void runPreview()}>
            Rodar prévia (promo-core, se disponível)
          </button>
          {preview && <p className="mt-2 text-sm text-muted-foreground">{preview}</p>}
        </fieldset>

        <div className="mt-4 flex flex-wrap gap-2">
          <button
            type="button"
            className={btn}
            disabled={save.isPending || unavailable || !form.name.trim()}
            onClick={() => save.mutate()}
          >
            {save.isPending ? "Salvando…" : form.id ? "Salvar alterações" : "Criar promoção"}
          </button>
          {form.id && (
            <button type="button" className={btn2} onClick={() => setForm(emptyForm)}>
              Cancelar edição
            </button>
          )}
          {unavailable && (
            <span className="self-center text-xs text-destructive">
              Salvar desabilitado: servidor/migration de promoções indisponível (erro acima).
            </span>
          )}
          {form.status === "active" && form.startsAt && Date.parse(form.startsAt) > Date.now() && (
            <span className="self-center text-xs text-muted-foreground">
              Agendada: passa a valer em {new Date(form.startsAt).toLocaleString("pt-BR")}.
            </span>
          )}
        </div>
      </section>

      {list.isSuccess && (
        <section className={card} aria-label="Desempenho das promoções">
          <h3 className="mb-2 font-semibold">Desempenho</h3>
          <p className="mb-2 text-sm text-muted-foreground">
            Números reais dos resgates no servidor, por promoção: use o botão “Desempenho” em cada
            promoção acima. Sem resgate, o servidor retorna zeros — nada é estimado aqui.
          </p>
          {Object.values(perf).filter((r): r is PerfRow => typeof r !== "string").length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-muted text-left">
                  <tr>
                    <th scope="col" className="p-2">
                      Promoção
                    </th>
                    <th scope="col" className="p-2">
                      Usos
                    </th>
                    <th scope="col" className="p-2">
                      Pedidos
                    </th>
                    <th scope="col" className="p-2">
                      Clientes
                    </th>
                    <th scope="col" className="p-2">
                      Desconto concedido
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {Object.values(perf)
                    .filter((r): r is PerfRow => typeof r !== "string")
                    .map((r) => (
                      <tr key={r.id} className="border-t border-border">
                        <td className="p-2">{r.name}</td>
                        <td className="p-2">{r.uses ?? "—"}</td>
                        <td className="p-2">{r.orders ?? "—"}</td>
                        <td className="p-2">{r.customers ?? "—"}</td>
                        <td className="p-2">
                          {r.discountCents != null ? formatBRL(r.discountCents / 100) : "—"}
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
