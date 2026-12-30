import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronRight,
  Clock,
  Copy,
  MapPin,
  MessageCircle,
  Package,
  Printer,
  RefreshCw,
  RotateCcw,
  Search,
  ShoppingBag,
  Star,
  Store,
  Truck,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { STORE_CONTACT, STORE_NAME, WHATSAPP_NUMBER } from "@/config/store";
import { formatBRL } from "@/data/products";
import { Loading } from "@/components/Loading";
import { OrderHistorySkeleton } from "@/components/Skeletons";
import { useAuth } from "@/lib/auth";
import { useCart } from "@/lib/cart";
import { useCatalog, useEnsureProducts, useStoreBranding } from "@/lib/catalog";
import { formatGrams } from "@/lib/product-sale";
import { repurchaseSelectionSummary } from "@/lib/ops-operation-core";
import {
  buildOrderTimeline,
  buildRepurchase,
  cancelEligibility,
  countMyOrders,
  customerStatusLabel,
  filterMyOrders,
  formatOrderNumber,
  isOrderHistory,
  isOrderInProgress,
  normalizeCustomerOrder,
  normalizeCustomerOrders,
  pendingSubstitutions,
  sortMyOrders,
  substitutionPriceDifference,
  summarizeOrderValues,
  validateOrderReview,
  validateSubstitutionDecision,
  type CustomerOrder,
  type MyOrdersPeriod,
  type MyOrdersScope,
} from "@/lib/my-orders-core";

/**
 * Fase 26 — Meus Pedidos (UI sobre `my-orders-core`).
 *
 * Server functions reais (`my-orders.functions.ts`, envelope
 * `{ ok: true, data }` / `{ ok: false, error, message }`):
 *   logado: listMyOrders({ limit, offset }), getMyOrder({ order_id }),
 *     decideMySubstitution / requestMyCancellation / reviewMyOrder /
 *     respondMyInfoRequest ({ order_id, ..., idempotency_key: uuid })
 *   visitante (token identifica o pedido, sem order_id):
 *     getGuestMyOrder({ token }), decideGuestSubstitution,
 *     requestGuestCancellation, reviewGuestOrder,
 *     respondGuestInfoRequest ({ token, ..., idempotency_key: uuid })
 *   Substituição aprovada leva approved_action substitute|removal;
 *   info é confirmar (confirmed) ou corrigir (confirmed=false+response),
 *   e a correção não altera o pedido sozinha. Avaliação 1x pós-entrega.
 *   `migrationApplied=false` = fallback sem a 0017: leitura honesta,
 *   ações novas indisponíveis (banner na tela, nada simulado).
 *
 * Detalhe/lista são adaptados p/ `normalizeCustomerOrder(s)` do core
 * (timeline -> events; substituições em centavos -> reais), que descarta
 * nota interna/custo/responsável. Extras: infoRequests,
 * cancellationRequests, actions, guestLink, migrationApplied.
 */
import {
  decideGuestSubstitution,
  decideMySubstitution,
  getGuestMyOrder,
  getMyOrder,
  listMyOrders,
  requestGuestCancellation,
  requestMyCancellation,
  respondGuestInfoRequest,
  respondMyInfoRequest,
  reviewGuestOrder,
  reviewMyOrder,
} from "@/lib/my-orders.functions";

export type MyOrderFilter = MyOrdersScope;
export type { MyOrdersPeriod };

export type MyOrdersProps = {
  filter: MyOrdersScope;
  period: MyOrdersPeriod;
  selectedOrderId?: string | undefined;
  guestToken?: string | undefined;
  onFilterChange: (filter: MyOrdersScope) => void;
  onPeriodChange: (period: MyOrdersPeriod) => void;
  onSelectOrder: (orderId: string | null) => void;
  onGuestTokenChange: (token: string | null) => void;
};

/** Polling do andamento (mesmo ritmo do painel operacional, Fase 25).
 * Visitante é mais espaçado: o lookup por token tem rate limit no
 * servidor (30/10min por IP, compartilhado com as ações do visitante). */
const POLL_MS = 15_000;
const GUEST_POLL_MS = 45_000;

// ---------------------------------------------------------------------------
// Extras do servidor fora do CustomerOrder + envelopes
// ---------------------------------------------------------------------------

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === "object" ? (v as Rec) : {});
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;
const num = (v: unknown): number | undefined => {
  const n = typeof v === "string" ? Number(v.replace(",", ".")) : (v as number);
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
};
const pick = (r: Rec, ...keys: string[]): unknown => {
  for (const k of keys) if (r[k] !== undefined && r[k] !== null) return r[k];
  return undefined;
};
const pickStr = (r: Rec, ...keys: string[]) => str(pick(r, ...keys));
const pickNum = (r: Rec, ...keys: string[]) => num(pick(r, ...keys));

type InfoRequest = {
  id?: string | undefined;
  kind?: string | undefined;
  title: string;
  message?: string | undefined;
  currentValue?: string | undefined;
  expiresAt?: string | undefined;
};

type OrderExtras = {
  infoRequests: InfoRequest[];
  cancellation?:
    | { status?: string | undefined; reason?: string | undefined; createdAt?: string | undefined }
    | undefined;
  estimatedAt?: string | undefined;
  pickupAddress?: string | undefined;
  customerName?: string | undefined;
  customerPhone?: string | undefined;
  amountPaid?: number | undefined;
  amountRemaining?: number | undefined;
  changeFor?: number | undefined;
  /** Lista: contagens prontas do servidor (itens não vêm na lista). */
  itemsQuantity?: number | undefined;
  pendingSubstitutions?: number | undefined;
  pendingInfoRequests?: number | undefined;
  /** Detalhe: ações prontas + fallback sem a migration 0017. */
  actions?:
    | {
        canRequestCancellation: boolean;
        cancellationMode?: string | undefined;
        canReview: boolean;
      }
    | undefined;
  migrationApplied?: boolean | undefined;
  guestLinkExpiresAt?: string | undefined;
};

type OrderView = { order: CustomerOrder; extras: OrderExtras };

function addressText(v: unknown): string | undefined {
  if (typeof v === "string") return str(v);
  const r = rec(v);
  const parts = [
    pickStr(r, "street", "address", "logradouro"),
    pickStr(r, "number", "numero"),
    pickStr(r, "complement", "complemento"),
    pickStr(r, "district", "neighborhood", "bairro"),
    pickStr(r, "city", "cidade"),
    pickStr(r, "state", "uf"),
    pickStr(r, "cep", "zipCode", "zip_code"),
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : undefined;
}

const INFO_KIND_LABELS: Record<string, string> = {
  confirm_address: "Confirme o endereço",
  confirm_phone: "Confirme o telefone",
  confirm_schedule: "Confirme o horário",
  confirm_weight: "Confirme o peso separado",
  other: "Confirmação da loja",
  address: "Confirme o endereço",
  delivery_address: "Confirme o endereço de entrega",
  phone: "Confirme o telefone",
  customer_phone: "Confirme o telefone",
  schedule: "Confirme o horário",
  scheduled_slot: "Confirme o horário",
  weight: "Confirme o peso separado",
  payment: "Confirme o pagamento",
};

function extrasOf(raw: unknown): OrderExtras {
  const r = rec(raw);
  const infoRaw = pick(
    r,
    "infoRequests",
    "info_requests",
    "pendingInfoRequests",
    "pending_info_requests",
    "customerInfoRequests",
    "customer_info_requests",
  );
  const infoRequests: InfoRequest[] = (Array.isArray(infoRaw) ? infoRaw : [])
    .map(rec)
    .filter((c) => {
      const status = (pickStr(c, "status") ?? "pending").toLowerCase();
      return status === "pending" || status === "open" || status === "requested";
    })
    .map((c) => {
      const kind = pickStr(c, "kind", "type", "field");
      return {
        id: pickStr(c, "id", "requestId", "request_id"),
        kind,
        title:
          pickStr(c, "title", "label") ??
          (kind
            ? (INFO_KIND_LABELS[kind.toLowerCase()] ?? "A loja pediu uma confirmação")
            : "A loja pediu uma confirmação"),
        message: pickStr(c, "message", "question", "description", "detail"),
        currentValue: pickStr(c, "currentValue", "current_value", "value"),
        expiresAt: pickStr(c, "expiresAt", "expires_at"),
      };
    });
  const cancelList = pick(r, "cancellationRequests", "cancellation_requests");
  const cancelRaw = rec(
    (Array.isArray(cancelList) ? cancelList[0] : undefined) ??
      pick(r, "cancellationRequest", "cancellation_request", "cancellation"),
  );
  const cancellation =
    Object.keys(cancelRaw).length > 0
      ? {
          status: pickStr(cancelRaw, "status"),
          reason: pickStr(cancelRaw, "reason", "motivo"),
          createdAt: pickStr(cancelRaw, "createdAt", "created_at", "requestedAt", "requested_at"),
        }
      : pickStr(r, "cancellationRequestedAt", "cancellation_requested_at")
        ? {
            status: "pending",
            reason: pickStr(r, "cancellationReason", "cancellation_reason"),
            createdAt: pickStr(r, "cancellationRequestedAt", "cancellation_requested_at"),
          }
        : undefined;
  const payment = rec(pick(r, "payment", "pagamento"));
  return {
    infoRequests,
    cancellation,
    estimatedAt: pickStr(r, "estimatedAt", "estimated_at", "estimatedDeliveryAt", "eta"),
    pickupAddress: addressText(
      pick(r, "pickupAddress", "pickup_address", "storeAddress", "store_address"),
    ),
    customerName: pickStr(r, "customerName", "customer_name"),
    customerPhone: pickStr(r, "customerPhone", "customer_phone"),
    amountPaid:
      pickNum(r, "amountPaid", "amount_paid") ?? pickNum(payment, "amountPaid", "paidAmount"),
    amountRemaining:
      pickNum(r, "amountRemaining", "amount_remaining") ??
      pickNum(payment, "amountRemaining", "remaining"),
    changeFor: pickNum(r, "changeFor", "change_for", "trocoPara"),
    itemsQuantity: pickNum(r, "itemsQuantity", "items_quantity"),
    pendingSubstitutions: pickNum(r, "pendingSubstitutions", "pending_substitutions"),
    pendingInfoRequests: pickNum(r, "pendingInfoRequests", "pending_info_requests"),
    actions:
      r["actions"] && typeof r["actions"] === "object"
        ? {
            canRequestCancellation: rec(r["actions"])["canRequestCancellation"] === true,
            cancellationMode: pickStr(rec(r["actions"]), "cancellationMode"),
            canReview: rec(r["actions"])["canReview"] === true,
          }
        : undefined,
    migrationApplied:
      typeof r["migrationApplied"] === "boolean" ? r["migrationApplied"] : undefined,
    guestLinkExpiresAt: pickStr(rec(r["guestLink"]), "expiresAt"),
  };
}

/**
 * Detalhe das functions -> entrada do core: timeline vira events e
 * substituições (centavos, nomes planos) viram o formato aninhado.
 */
function adaptDetail(raw: unknown): unknown {
  const r = rec(raw);
  const timeline = Array.isArray(r["timeline"]) ? r["timeline"].map(rec) : [];
  const subs = Array.isArray(r["substitutions"]) ? r["substitutions"].map(rec) : [];
  if (!timeline.length && !subs.length) return raw;
  return {
    ...r,
    events: timeline.map((e) => ({
      id: e["id"],
      status: e["toStatus"] ?? e["to_status"],
      occurredAt: e["at"] ?? e["occurredAt"],
    })),
    substitutions: subs.map((sub) => {
      const originalQty = pickNum(sub, "originalQty", "original_qty") ?? 1;
      const originalSubtotalCents = pickNum(
        sub,
        "originalSubtotalCents",
        "original_subtotal_cents",
      );
      const substituteUnitPriceCents = pickNum(
        sub,
        "substituteUnitPriceCents",
        "substitute_unit_price_cents",
      );
      const priceDiffCents = pickNum(sub, "priceDiffCents", "price_diff_cents");
      const hasSubstitute = !!(
        pickStr(sub, "substituteName", "substitute_name") ||
        pickStr(sub, "substituteProductId", "substitute_product_id")
      );
      return {
        ...sub,
        orderItemId: pickStr(sub, "itemId", "item_id"),
        action:
          pickStr(sub, "approvedAction", "approved_action") ??
          (hasSubstitute ? "substitute" : null),
        original: {
          name: pickStr(sub, "originalName", "original_name"),
          quantity: originalQty,
          unitPrice:
            originalSubtotalCents !== undefined && originalQty > 0
              ? originalSubtotalCents / 100 / originalQty
              : undefined,
        },
        substitute: hasSubstitute
          ? {
              productId: pickStr(sub, "substituteProductId", "substitute_product_id"),
              name: pickStr(sub, "substituteName", "substitute_name"),
              variantName: pickStr(sub, "substituteVariantName", "substitute_variant_name"),
              quantity: pickNum(sub, "substituteQty", "substitute_qty"),
              unitPrice:
                substituteUnitPriceCents !== undefined ? substituteUnitPriceCents / 100 : undefined,
            }
          : null,
        priceDifference: priceDiffCents !== undefined ? priceDiffCents / 100 : undefined,
      };
    }),
  };
}

function toView(raw: unknown): OrderView | null {
  const order = normalizeCustomerOrder(adaptDetail(raw));
  return order ? { order, extras: extrasOf(raw) } : null;
}

export type MyOrdersListView = {
  views: OrderView[];
  total: number;
  migrationApplied?: boolean | undefined;
};

/** Envelope { ok, data: { items, total, migrationApplied } }. */
function unwrapList(res: unknown): MyOrdersListView {
  const r = rec(res);
  if (r["ok"] === false)
    throw new Error(str(r["message"]) ?? "Não foi possível carregar seus pedidos.");
  const data = rec(r["data"] ?? res);
  const rows = Array.isArray(data["items"]) ? data["items"] : [];
  const normalized = normalizeCustomerOrders(rows);
  const byId = new Map(rows.map((row) => [pickStr(rec(row), "id"), row]));
  return {
    views: normalized.map((order) => ({ order, extras: extrasOf(byId.get(order.id)) })),
    total: pickNum(data, "total") ?? normalized.length,
    migrationApplied:
      typeof data["migrationApplied"] === "boolean" ? data["migrationApplied"] : undefined,
  };
}

/** Envelope { ok, data: MyOrderDetail }. */
function unwrapOrder(res: unknown): OrderView {
  const r = rec(res);
  if (r["ok"] === false)
    throw new Error(str(r["message"]) ?? "Não foi possível carregar o pedido.");
  const view = toView(r["data"] ?? res);
  if (!view) throw new Error("Pedido não encontrado.");
  return view;
}

/** Mutação { ok, data: { duplicate, nextStep, status, ... } }. */
function mutationMessage(res: unknown, fallback: string): string {
  const r = rec(res);
  if (r["ok"] === false) throw new Error(str(r["message"]) ?? fallback);
  const data = rec(r["data"]);
  return str(data["nextStep"]) ?? str(r["message"]) ?? fallback;
}

const errorText = (e: unknown, fallback: string) =>
  e instanceof Error && e.message.trim() ? e.message.slice(0, 300) : fallback;

// ---------------------------------------------------------------------------
// Rótulos e datas (só o que o servidor informou)
// ---------------------------------------------------------------------------

const PAYMENT_METHOD_LABELS: Record<string, string> = {
  pix: "Pix",
  pix_online: "Pix online",
  card_on_delivery: "Cartão na entrega/retirada",
  card_online: "Cartão online",
  cash: "Dinheiro",
};
const PAYMENT_STATUS_LABELS: Record<string, string> = {
  pending: "Pendente",
  processing: "Processando",
  authorized: "Autorizado",
  paid: "Pago",
  failed: "Falhou",
  expired: "Expirado",
  cancelled: "Cancelado",
  partially_refunded: "Reembolsado parcial",
  refunded: "Reembolsado",
  disputed: "Em disputa",
  unpaid: "A pagar",
};

function formatDateTime(iso?: string | null): string | undefined {
  if (!iso) return undefined;
  const d = new Date(iso.length === 10 ? `${iso}T12:00:00` : iso);
  if (Number.isNaN(d.getTime())) return undefined;
  return iso.length === 10
    ? d.toLocaleDateString("pt-BR", {
        weekday: "short",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
      })
    : d.toLocaleString("pt-BR", {
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
}

const FILTER_TABS: { value: MyOrdersScope; label: string }[] = [
  { value: "in_progress", label: "Em andamento" },
  { value: "history", label: "Histórico" },
  { value: "all", label: "Todos" },
];
const PERIOD_OPTIONS: { value: MyOrdersPeriod; label: string }[] = [
  { value: "all", label: "Todo o período" },
  { value: "last_7_days", label: "Últimos 7 dias" },
  { value: "last_30_days", label: "Últimos 30 dias" },
  { value: "last_90_days", label: "Últimos 90 dias" },
  { value: "last_6_months", label: "Últimos 6 meses" },
  { value: "last_12_months", label: "Último ano" },
];

const box = "rounded-2xl border border-border bg-card p-5";
const primaryBtn =
  "inline-flex min-h-10 items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary-dark disabled:cursor-not-allowed disabled:opacity-50";
const outlineBtn =
  "inline-flex min-h-10 items-center justify-center gap-2 rounded-lg border border-input px-3 py-2 text-sm font-semibold hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50";
const dangerBtn =
  "inline-flex min-h-10 items-center justify-center gap-2 rounded-lg border border-destructive/50 px-3 py-2 text-sm font-semibold text-destructive hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-50";

type ServerCall = (opts: { data: Record<string, unknown> }) => Promise<unknown>;
const orderNumber = (o: CustomerOrder) => formatOrderNumber(o.orderNumber, o.id);

// ---------------------------------------------------------------------------
// Tela principal
// ---------------------------------------------------------------------------

export function MyOrders({
  filter,
  period,
  selectedOrderId,
  guestToken,
  onFilterChange,
  onPeriodChange,
  onSelectOrder,
  onGuestTokenChange,
}: MyOrdersProps) {
  const { user, loading: authLoading } = useAuth();
  const qc = useQueryClient();
  const branding = useStoreBranding();
  const [search, setSearch] = useState("");
  const [tokenInput, setTokenInput] = useState("");
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [repurchaseOrderId, setRepurchaseOrderId] = useState<string | null>(null);

  const callList = useServerFn(listMyOrders) as unknown as ServerCall;
  const callGet = useServerFn(getMyOrder) as unknown as ServerCall;
  const callGetGuest = useServerFn(getGuestMyOrder) as unknown as ServerCall;

  const guest = !!guestToken;
  const canLoad = !authLoading && (!!user || guest);
  const identityKey = guest ? `guest:${guestToken}` : `user:${user?.id ?? "anon"}`;

  // Lista é só do cliente logado; visitante abre direto o pedido do token.
  const listQ = useQuery({
    queryKey: ["my-orders", identityKey],
    enabled: canLoad && !guest,
    queryFn: async () => unwrapList(await callList({ data: { limit: 100, offset: 0 } })),
    // Polling só enquanto houver pedido em andamento; histórico não muda sozinho.
    refetchInterval: (query) =>
      query.state.data?.views.some((v) => isOrderInProgress(v.order)) ? POLL_MS : false,
    refetchOnWindowFocus: true,
  });

  const views = useMemo(() => listQ.data?.views ?? [], [listQ.data]);
  const orders = useMemo(() => views.map((v) => v.order), [views]);
  const counts = useMemo(() => countMyOrders(orders), [orders]);
  const visible = useMemo(() => {
    const filtered = sortMyOrders(
      filterMyOrders(orders, { scope: filter, period, search: search.trim() || undefined }),
    );
    const byId = new Map(views.map((v) => [v.order.id, v]));
    return filtered.map((o) => byId.get(o.id)).filter((v): v is OrderView => !!v);
  }, [orders, views, filter, period, search]);

  // Visitante: o token já identifica o pedido; logado: detalhe do selecionado.
  const detailId = guest ? undefined : selectedOrderId;
  const detailQ = useQuery({
    queryKey: ["my-order", identityKey, detailId ?? "token"],
    enabled: canLoad && (!!detailId || guest),
    queryFn: async () =>
      unwrapOrder(
        guestToken
          ? await callGetGuest({ data: { token: guestToken } })
          : await callGet({ data: { order_id: detailId } }),
      ),
    refetchInterval: (query) =>
      query.state.data && isOrderInProgress(query.state.data.order)
        ? guest
          ? GUEST_POLL_MS
          : POLL_MS
        : false,
    refetchOnWindowFocus: true,
  });
  const detail = detailQ.data;

  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ["my-orders", identityKey] });
    void qc.invalidateQueries({ queryKey: ["my-order", identityKey] });
  };

  const whatsappHref = (o: CustomerOrder) => {
    const number = (branding?.contactWhatsapp || WHATSAPP_NUMBER).replace(/\D/g, "");
    const text = `Olá, ${STORE_NAME}! Quero falar sobre meu pedido ${orderNumber(o)} (${customerStatusLabel(o)}).`;
    return `https://wa.me/${number}?text=${encodeURIComponent(text)}`;
  };

  const submitToken = () => {
    const token = tokenInput.trim();
    if (token.length < 20 || token.length > 200) {
      setTokenError("Confira o código de acompanhamento recebido ao finalizar o pedido.");
      return;
    }
    setTokenError(null);
    onGuestTokenChange(token);
  };

  if (authLoading)
    return <Loading label="Carregando seus pedidos..." className="justify-center py-16" />;

  if (!user && !guest) {
    return (
      <div className="mx-auto max-w-xl space-y-4">
        <section className={box} aria-label="Entrar para ver pedidos">
          <h2 className="flex items-center gap-2 font-bold">
            <ShoppingBag className="size-5 text-primary" aria-hidden /> Entre para ver seus pedidos
          </h2>
          <p className="mt-2 text-sm text-muted-foreground">
            Com sua conta você acompanha o andamento, repete compras, aprova substituições e avalia
            pedidos entregues.
          </p>
          <Link to="/conta" className={`${primaryBtn} mt-4`}>
            Entrar ou criar conta
          </Link>
        </section>
        <section className={box} aria-label="Acompanhar pedido como visitante">
          <h2 className="font-bold">Comprou como visitante?</h2>
          <p className="mt-2 text-sm text-muted-foreground">
            Informe o código de acompanhamento exibido ao finalizar o pedido. Ele é pessoal e tem
            validade: não compartilhe com outras pessoas.
          </p>
          <form
            className="mt-4 flex flex-col gap-2 sm:flex-row"
            onSubmit={(e) => {
              e.preventDefault();
              submitToken();
            }}
          >
            <label className="sr-only" htmlFor="guest-token">
              Código de acompanhamento
            </label>
            <input
              id="guest-token"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="Código de acompanhamento"
              autoComplete="off"
              className="min-h-11 flex-1 rounded-lg border border-input bg-background px-3 text-sm"
            />
            <button type="submit" className={primaryBtn}>
              Acompanhar pedido
            </button>
          </form>
          {tokenError && (
            <p role="alert" className="mt-2 text-sm text-destructive">
              {tokenError}
            </p>
          )}
        </section>
      </div>
    );
  }

  const refreshing = listQ.isFetching || detailQ.isFetching;
  const updatedAt = Math.max(listQ.dataUpdatedAt, detailQ.dataUpdatedAt);
  const detailPanel =
    !detailId && !guest ? (
      <div className={`${box} text-center print:hidden`}>
        <Package className="mx-auto size-8 text-muted-foreground" aria-hidden />
        <h2 className="mt-2 font-bold">Selecione um pedido</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          O andamento, os itens, o pagamento e as ações do pedido aparecem aqui.
        </p>
      </div>
    ) : detailQ.isLoading ? (
      <OrderHistorySkeleton count={1} />
    ) : detailQ.isError || !detail ? (
      <div className={`${box} text-center`} role="alert">
        <AlertTriangle className="mx-auto size-6 text-destructive" aria-hidden />
        <h2 className="mt-2 font-bold">Não foi possível abrir este pedido</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {errorText(
            detailQ.error,
            guest
              ? "O código pode ter expirado ou sido revogado. Confira e tente de novo."
              : "Ele pode ter sido removido ou a conexão falhou.",
          )}
        </p>
        <div className="mt-4 flex flex-wrap justify-center gap-2">
          <button type="button" className={primaryBtn} onClick={() => void detailQ.refetch()}>
            Tentar novamente
          </button>
          {guest ? (
            <button type="button" className={outlineBtn} onClick={() => onGuestTokenChange(null)}>
              Informar outro código
            </button>
          ) : (
            <button type="button" className={outlineBtn} onClick={() => onSelectOrder(null)}>
              <ArrowLeft className="size-4" aria-hidden /> Voltar à lista
            </button>
          )}
        </div>
      </div>
    ) : (
      <OrderDetail
        view={detail}
        guestToken={guestToken}
        whatsappHref={whatsappHref(detail.order)}
        onChanged={invalidate}
        repurchaseOpen={repurchaseOrderId === detail.order.id}
        onRepurchaseOpen={(open) => setRepurchaseOrderId(open ? detail.order.id : null)}
      />
    );

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3 print:hidden">
        <p className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
          <Clock className="size-4" aria-hidden />
          {orders.some(isOrderInProgress) || (detail && isOrderInProgress(detail.order))
            ? `Andamento atualizado automaticamente a cada ${guest ? 45 : 15} segundos.`
            : "Sem pedidos em andamento no momento."}
          {updatedAt > 0 && (
            <span>
              Última atualização às{" "}
              {new Date(updatedAt).toLocaleTimeString("pt-BR", {
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
              })}
              .
            </span>
          )}
        </p>
        <button
          type="button"
          className={outlineBtn}
          disabled={refreshing}
          onClick={() => {
            void listQ.refetch();
            if (detailId || guest) void detailQ.refetch();
          }}
        >
          <RefreshCw className={`size-4 ${refreshing ? "animate-spin" : ""}`} aria-hidden />
          Atualizar agora
        </button>
      </div>

      {guest && (
        <p className="mt-4 rounded-xl border border-border bg-accent px-4 py-3 text-sm text-accent-foreground print:hidden">
          Você está acompanhando como visitante pelo código do pedido. Não compartilhe este link:
          quem tiver o código vê este pedido.{" "}
          <button
            type="button"
            className="font-semibold underline"
            onClick={() => onGuestTokenChange(null)}
          >
            {user ? "Ver os pedidos da minha conta" : "Sair do acompanhamento"}
          </button>
        </p>
      )}

      {listQ.isLoading ? (
        <div className="mt-6">
          <OrderHistorySkeleton />
        </div>
      ) : listQ.isError ? (
        <section className={`${box} mt-6 text-center`} role="alert">
          <AlertTriangle className="mx-auto size-6 text-destructive" aria-hidden />
          <h2 className="mt-2 font-bold">
            {guest
              ? "Não encontramos um pedido para este código"
              : "Não foi possível carregar seus pedidos"}
          </h2>
          <p className="mx-auto mt-1 max-w-md text-sm text-muted-foreground">
            {errorText(
              listQ.error,
              guest
                ? "Confira se o código foi copiado inteiro; ele também pode ter expirado."
                : "Tente novamente em instantes.",
            )}
          </p>
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            <button type="button" className={primaryBtn} onClick={() => void listQ.refetch()}>
              Tentar novamente
            </button>
            {guest && (
              <button type="button" className={outlineBtn} onClick={() => onGuestTokenChange(null)}>
                Informar outro código
              </button>
            )}
          </div>
        </section>
      ) : guest ? (
        <div className="mt-6">{detailPanel}</div>
      ) : (
        <div className="mt-6 grid items-start gap-6 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
          <section
            id="my-orders-tabpanel"
            role="tabpanel"
            aria-labelledby={`my-orders-tab-${filter}`}
            aria-label="Lista de pedidos"
            className="print:hidden"
          >
            <div className="flex flex-wrap gap-2" role="tablist" aria-label="Filtrar pedidos">
              {FILTER_TABS.map((t, tabIndex) => (
                <button
                  key={t.value}
                  id={`my-orders-tab-${t.value}`}
                  type="button"
                  role="tab"
                  aria-selected={filter === t.value}
                  aria-controls="my-orders-tabpanel"
                  tabIndex={filter === t.value ? 0 : -1}
                  onClick={() => onFilterChange(t.value)}
                  onKeyDown={(e) => {
                    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
                    e.preventDefault();
                    const dir = e.key === "ArrowRight" ? 1 : -1;
                    const next =
                      FILTER_TABS[(tabIndex + dir + FILTER_TABS.length) % FILTER_TABS.length]!;
                    onFilterChange(next.value);
                    document.getElementById(`my-orders-tab-${next.value}`)?.focus();
                  }}
                  className={`min-h-11 rounded-full px-4 py-2 text-sm font-semibold ${
                    filter === t.value
                      ? "bg-primary text-primary-foreground"
                      : "border border-input hover:bg-accent"
                  }`}
                >
                  {t.label} (
                  {t.value === "in_progress"
                    ? counts.inProgress
                    : t.value === "history"
                      ? counts.history
                      : counts.all}
                  )
                </button>
              ))}
            </div>
            <div className="mt-3 flex flex-col gap-2 sm:flex-row">
              <div className="relative flex-1">
                <Search
                  className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
                  aria-hidden
                />
                <label className="sr-only" htmlFor="my-orders-search">
                  Buscar por número do pedido
                </label>
                <input
                  id="my-orders-search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Buscar por número do pedido"
                  className="min-h-11 w-full rounded-lg border border-input bg-background pl-9 pr-3 text-sm"
                />
              </div>
              <label className="sr-only" htmlFor="my-orders-period">
                Período
              </label>
              <select
                id="my-orders-period"
                value={period}
                onChange={(e) => onPeriodChange(e.target.value as MyOrdersPeriod)}
                className="min-h-11 rounded-lg border border-input bg-background px-3 text-sm"
              >
                {PERIOD_OPTIONS.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>
            </div>

            {visible.length === 0 ? (
              <div className={`${box} mt-4 text-center`}>
                <Package className="mx-auto size-8 text-muted-foreground" aria-hidden />
                <h2 className="mt-2 font-bold">
                  {search || period !== "all"
                    ? "Nenhum pedido encontrado com esses filtros"
                    : filter === "in_progress"
                      ? "Nenhum pedido em andamento"
                      : filter === "history"
                        ? "Nenhum pedido no histórico ainda"
                        : "Você ainda não fez pedidos"}
                </h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  {filter === "in_progress" && counts.history > 0
                    ? "Seus pedidos concluídos estão no histórico."
                    : "Quando você comprar, o andamento aparece aqui."}
                </p>
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  {(search || period !== "all") && (
                    <button
                      type="button"
                      className={outlineBtn}
                      onClick={() => {
                        setSearch("");
                        onPeriodChange("all");
                      }}
                    >
                      Limpar filtros
                    </button>
                  )}
                  {filter === "in_progress" && counts.history > 0 && (
                    <button
                      type="button"
                      className={outlineBtn}
                      onClick={() => onFilterChange("history")}
                    >
                      Ver histórico
                    </button>
                  )}
                  <Link to="/" className={primaryBtn}>
                    Fazer um pedido
                  </Link>
                </div>
              </div>
            ) : (
              <ul className="mt-4 space-y-3">
                {visible.map(({ order: o, extras }) => {
                  const pendingSub =
                    (extras.pendingSubstitutions ?? pendingSubstitutions(o).length) > 0;
                  const selected = detailId === o.id;
                  const scheduled = buildOrderTimeline(o).scheduled;
                  return (
                    <li
                      key={o.id}
                      className={`rounded-2xl border bg-card p-4 ${
                        selected ? "border-primary" : "border-border"
                      }`}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div>
                          <p className="font-bold">Pedido {orderNumber(o)}</p>
                          <p className="text-xs text-muted-foreground">
                            {formatDateTime(o.createdAt) ?? "Data não informada"}
                            {(extras.itemsQuantity ?? o.items.length) > 0 &&
                              ` · ${extras.itemsQuantity ?? o.items.reduce((s, i) => s + i.quantity, 0)} item(ns)`}
                          </p>
                        </div>
                        <span
                          className={`rounded-full px-2.5 py-1 text-xs font-semibold ${
                            o.status === "cancelled"
                              ? "bg-destructive/10 text-destructive"
                              : o.status === "delivered"
                                ? "bg-accent text-accent-foreground"
                                : "bg-primary/10 text-primary"
                          }`}
                        >
                          {customerStatusLabel(o)}
                        </span>
                      </div>
                      {o.items.length > 0 && (
                        <p className="mt-2 line-clamp-2 text-sm text-muted-foreground">
                          {o.items
                            .slice(0, 4)
                            .map((i) => i.name)
                            .join(", ")}
                          {o.items.length > 4 && ` e mais ${o.items.length - 4}`}
                        </p>
                      )}
                      <p className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
                        {o.fulfillment === "pickup" ? (
                          <Store className="size-3.5" aria-hidden />
                        ) : (
                          <Truck className="size-3.5" aria-hidden />
                        )}
                        {o.fulfillment === "pickup"
                          ? "Retirada na loja"
                          : o.fulfillment === "delivery"
                            ? "Entrega"
                            : "Entrega/retirada não informada"}
                        {scheduled && ` · ${scheduled.label}`}
                      </p>
                      {(pendingSub ||
                        (extras.pendingInfoRequests ?? extras.infoRequests.length) > 0) && (
                        <p className="mt-2 flex items-center gap-1.5 rounded-md bg-accent px-2 py-1.5 text-xs font-semibold text-accent-foreground">
                          <AlertTriangle className="size-3.5" aria-hidden />
                          {pendingSub
                            ? "A loja aguarda sua decisão sobre uma substituição."
                            : "A loja pediu uma confirmação sua."}
                        </p>
                      )}
                      <div className="mt-3 flex flex-wrap items-center gap-2">
                        <span className="mr-auto font-bold">
                          {o.total !== null ? formatBRL(o.total) : "Total não informado"}
                        </span>
                        {(extras.itemsQuantity ?? o.items.length) > 0 && (
                          <button
                            type="button"
                            className={outlineBtn}
                            onClick={() => {
                              onSelectOrder(o.id);
                              setRepurchaseOrderId(o.id);
                            }}
                          >
                            <RotateCcw className="size-4" aria-hidden /> Comprar de novo
                          </button>
                        )}
                        <button
                          type="button"
                          className={primaryBtn}
                          aria-current={selected || undefined}
                          onClick={() => onSelectOrder(o.id)}
                        >
                          Ver detalhes <ChevronRight className="size-4" aria-hidden />
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
            {listQ.data && listQ.data.total > views.length && (
              <p className="mt-3 text-xs text-muted-foreground">
                Mostrando os {views.length} pedidos mais recentes de {listQ.data.total}.
              </p>
            )}
            {listQ.data?.migrationApplied === false && (
              <p className="mt-3 rounded-xl border border-border bg-accent px-3 py-2 text-xs text-accent-foreground">
                Acompanhamento básico ativo: substituições, cancelamento, avaliação e confirmações
                dependem da atualização do servidor (migration da Fase 26).
              </p>
            )}
            {counts.unknown > 0 && filter !== "all" && (
              <p className="mt-3 text-xs text-muted-foreground">
                {counts.unknown} pedido(s) sem situação registrada aparecem só em “Todos”.
              </p>
            )}
          </section>

          <section aria-label="Detalhe do pedido">{detailPanel}</section>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Detalhe do pedido
// ---------------------------------------------------------------------------

function OrderDetail({
  view,
  guestToken,
  whatsappHref,
  onChanged,
  repurchaseOpen,
  onRepurchaseOpen,
}: {
  view: OrderView;
  guestToken?: string | undefined;
  whatsappHref: string;
  onChanged: () => void;
  repurchaseOpen: boolean;
  onRepurchaseOpen: (open: boolean) => void;
}) {
  const { order, extras } = view;
  const callDecide = useServerFn(decideMySubstitution) as unknown as ServerCall;
  const callDecideGuest = useServerFn(decideGuestSubstitution) as unknown as ServerCall;
  const callCancel = useServerFn(requestMyCancellation) as unknown as ServerCall;
  const callCancelGuest = useServerFn(requestGuestCancellation) as unknown as ServerCall;
  const callRate = useServerFn(reviewMyOrder) as unknown as ServerCall;
  const callRateGuest = useServerFn(reviewGuestOrder) as unknown as ServerCall;
  const callConfirm = useServerFn(respondMyInfoRequest) as unknown as ServerCall;
  const callConfirmGuest = useServerFn(respondGuestInfoRequest) as unknown as ServerCall;

  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [stars, setStars] = useState(0);
  const [comment, setComment] = useState("");
  const [ackDiff, setAckDiff] = useState<Record<string, boolean>>({});
  const [corrections, setCorrections] = useState<Record<string, string>>({});
  const [correcting, setCorrecting] = useState<string | null>(null);
  useEffect(() => {
    setStars(0);
    setComment("");
    setCancelOpen(false);
    setCorrecting(null);
  }, [order.id]);

  // Idempotência: uma chave uuid por intenção de ação, reusada em retry
  // (mesma decisão não duplica) e descartada após o sucesso.
  const idemKeys = useRef(new Map<string, string>());
  const idemKey = (intent: string) => {
    const existing = idemKeys.current.get(intent);
    if (existing) return existing;
    const key = crypto.randomUUID();
    idemKeys.current.set(intent, key);
    return key;
  };
  const identity = guestToken ? { token: guestToken } : { order_id: order.id };
  const run = async (intent: string, fn: () => Promise<unknown>, okFallback: string) => {
    const res = await fn();
    const message = mutationMessage(res, okFallback);
    idemKeys.current.delete(intent);
    toast.success(message);
    onChanged();
    return res;
  };
  const onError = (fallback: string) => (e: unknown) => toast.error(errorText(e, fallback));

  const decideM = useMutation({
    mutationFn: (v: { substitutionId: string; decision: "approved" | "rejected" }) => {
      const sub = order.substitutions.find((x) => x.id === v.substitutionId);
      const removal = sub?.action === "removal" || !sub?.substitute;
      // Aprovar remoção sem substituto proposto: o core barra como
      // missing_substitute, mas a RPC aceita approved_action=removal.
      if (!(v.decision === "approved" && removal)) {
        const validation = validateSubstitutionDecision(order, v.substitutionId, v.decision, {
          acknowledgedPriceDifference: !!ackDiff[v.substitutionId],
        });
        if (!validation.ok) throw new Error(validation.message);
      }
      const intent = `decide:${v.substitutionId}:${v.decision}`;
      const data = {
        ...identity,
        substitution_id: v.substitutionId,
        decision: v.decision,
        ...(v.decision === "approved"
          ? { approved_action: removal ? "removal" : "substitute" }
          : {}),
        idempotency_key: idemKey(intent),
      };
      return run(
        intent,
        () => (guestToken ? callDecideGuest({ data }) : callDecide({ data })),
        v.decision === "approved"
          ? "Decisão registrada: troca aprovada."
          : "Decisão registrada: troca recusada.",
      );
    },
    onError: onError("Não foi possível registrar sua decisão. Tente novamente."),
  });
  const confirmM = useMutation({
    mutationFn: (v: {
      requestId?: string | undefined;
      confirmed: boolean;
      correction?: string;
    }) => {
      if (!v.requestId) throw new Error("Confirmação sem identificador; recarregue o pedido.");
      const intent = `info:${v.requestId}:${v.confirmed}`;
      const data = {
        ...identity,
        request_id: v.requestId,
        confirmed: v.confirmed,
        ...(v.correction ? { response: v.correction } : {}),
        idempotency_key: idemKey(intent),
      };
      return run(
        intent,
        () => (guestToken ? callConfirmGuest({ data }) : callConfirm({ data })),
        v.confirmed
          ? "Informação confirmada. Obrigado!"
          : "Correção enviada. A loja confere e aplica se estiver tudo certo.",
      );
    },
    onSuccess: () => setCorrecting(null),
    onError: onError("Não foi possível responder agora. Tente novamente."),
  });
  const cancelM = useMutation({
    mutationFn: () => {
      const intent = `cancel:${order.id}`;
      const data = {
        ...identity,
        ...(cancelReason.trim() ? { reason: cancelReason.trim() } : {}),
        idempotency_key: idemKey(intent),
      };
      return run(
        intent,
        () => (guestToken ? callCancelGuest({ data }) : callCancel({ data })),
        "Solicitação de cancelamento registrada.",
      );
    },
    onSuccess: () => setCancelOpen(false),
    onError: onError("Não foi possível pedir o cancelamento agora."),
  });
  const rateM = useMutation({
    mutationFn: () => {
      const validation = validateOrderReview(order, { rating: stars, comment });
      if (!validation.ok) throw new Error(validation.message);
      const intent = `review:${order.id}`;
      const data = {
        ...identity,
        rating: validation.rating,
        ...(validation.comment ? { comment: validation.comment } : {}),
        idempotency_key: idemKey(intent),
      };
      return run(
        intent,
        () => (guestToken ? callRateGuest({ data }) : callRate({ data })),
        "Avaliação registrada. Obrigado!",
      );
    },
    onError: onError("Não foi possível salvar sua avaliação."),
  });

  const timeline = buildOrderTimeline(order);
  const values = summarizeOrderValues(order);
  const pendingSubs = pendingSubstitutions(order);
  const decidedSubs = order.substitutions.filter((s) => s.status !== "pending");
  const cancel = cancelEligibility(order);
  // Solicitação (0017): automática antes da separação; em separação a loja
  // decide. Conferido em diante não pede por aqui.
  const actionsUnavailable = extras.migrationApplied === false;
  const canRequestCancel =
    !actionsUnavailable &&
    (extras.actions?.canRequestCancellation ??
      (cancel.allowed || order.status === "picking" || order.status === "awaiting_substitution"));
  const eta = formatDateTime(extras.estimatedAt);
  const pickupAddress = extras.pickupAddress ?? (STORE_CONTACT.address || undefined);
  const cancellationPending =
    extras.cancellation &&
    (!extras.cancellation.status ||
      ["pending", "open", "requested"].includes(extras.cancellation.status.toLowerCase()));

  return (
    <article
      className={`${box} print:border-0 print:p-0`}
      aria-label={`Pedido ${orderNumber(order)}`}
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold">Pedido {orderNumber(order)}</h2>
          <p className="text-sm text-muted-foreground">
            {formatDateTime(order.createdAt) ?? "Data não informada"} ·{" "}
            {order.storeName ?? STORE_NAME}
          </p>
        </div>
        <span
          className={`rounded-full px-3 py-1 text-sm font-semibold ${
            order.status === "cancelled"
              ? "bg-destructive/10 text-destructive"
              : order.status === "delivered"
                ? "bg-accent text-accent-foreground"
                : "bg-primary/10 text-primary"
          }`}
        >
          {customerStatusLabel(order)}
        </span>
      </header>

      {actionsUnavailable && (
        <p className="mt-4 rounded-xl border border-border bg-accent px-4 py-3 text-sm text-accent-foreground print:hidden">
          Acompanhamento básico: substituições, cancelamento, avaliação e confirmações dependem da
          atualização do servidor (migration da Fase 26) e ainda não estão disponíveis para este
          pedido. Nada foi simulado.
        </p>
      )}
      {guestToken && formatDateTime(extras.guestLinkExpiresAt) && (
        <p className="mt-3 text-xs text-muted-foreground print:hidden">
          Link de acompanhamento válido até {formatDateTime(extras.guestLinkExpiresAt)}.
        </p>
      )}

      {/* Andamento: só etapas/horários registrados */}
      <section className="mt-5" aria-label="Andamento do pedido">
        <h3 className="font-semibold">Andamento</h3>
        {timeline.steps.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">
            A loja ainda não registrou etapas para este pedido.
          </p>
        ) : (
          <ol className="mt-3">
            {timeline.steps.map((step, i) => (
              <li key={`${step.status}-${i}`} className="relative flex gap-3 pb-4 last:pb-0">
                {i < timeline.steps.length - 1 && (
                  <span
                    aria-hidden
                    className={`absolute left-[9px] top-5 h-[calc(100%-16px)] w-0.5 ${
                      step.state === "completed" ? "bg-primary" : "bg-border"
                    }`}
                  />
                )}
                <span
                  aria-hidden
                  className={`z-10 mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border-2 ${
                    step.state === "completed"
                      ? "border-primary bg-primary text-primary-foreground"
                      : step.state === "cancelled"
                        ? "border-destructive bg-destructive/10 text-destructive"
                        : "border-primary bg-background text-primary"
                  }`}
                >
                  {step.state === "completed" ? (
                    <Check className="size-3" />
                  ) : step.state === "cancelled" ? (
                    <X className="size-3" />
                  ) : (
                    <span className="size-2 animate-pulse rounded-full bg-primary" />
                  )}
                </span>
                <div className="min-w-0">
                  <p className="text-sm font-semibold">
                    {step.label}
                    {step.state === "current" && <span className="sr-only"> (etapa atual)</span>}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {formatDateTime(step.occurredAt) ?? "Horário não registrado"}
                  </p>
                </div>
              </li>
            ))}
          </ol>
        )}
        <p className="mt-2 text-sm text-muted-foreground">
          {eta ? (
            <>
              Previsão informada pela loja: <strong className="text-foreground">{eta}</strong>.
            </>
          ) : timeline.scheduled ? (
            <>
              {order.fulfillment === "pickup" ? "Retirada agendada" : "Entrega agendada"}:{" "}
              <strong className="text-foreground">{timeline.scheduled.label}</strong>. A loja ainda
              não informou uma previsão mais precisa.
            </>
          ) : isOrderInProgress(order) ? (
            "A loja ainda não informou uma previsão para este pedido."
          ) : null}
        </p>
      </section>

      {/* Informação pedida pela loja: confirmar ou corrigir */}
      {!actionsUnavailable && extras.infoRequests.length > 0 && (
        <section
          className="mt-5 rounded-xl border border-primary/40 bg-primary/5 p-4 print:hidden"
          aria-label="Confirmação pedida pela loja"
        >
          <h3 className="flex items-center gap-2 font-semibold">
            <AlertTriangle className="size-4 text-primary" aria-hidden /> A loja precisa da sua
            resposta
          </h3>
          {extras.infoRequests.map((req, i) => {
            const key = req.id ?? `info-${i}`;
            const correction = corrections[key] ?? "";
            return (
              <div key={key} className="mt-3 rounded-lg border border-border bg-card p-3">
                <p className="text-sm font-semibold">{req.title}</p>
                {req.message && <p className="mt-1 text-sm text-muted-foreground">{req.message}</p>}
                {req.currentValue && (
                  <p className="mt-1 text-sm">
                    No pedido consta: <strong>{req.currentValue}</strong>
                  </p>
                )}
                {formatDateTime(req.expiresAt) && (
                  <p className="mt-1 text-xs text-muted-foreground">
                    Responda até {formatDateTime(req.expiresAt)}.
                  </p>
                )}
                {correcting === key ? (
                  <form
                    className="mt-3"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (correction.trim().length >= 2)
                        confirmM.mutate({
                          requestId: req.id,
                          confirmed: false,
                          correction: correction.trim(),
                        });
                    }}
                  >
                    <label className="block text-sm font-medium" htmlFor={`correction-${key}`}>
                      Informação correta
                    </label>
                    <textarea
                      id={`correction-${key}`}
                      value={correction}
                      onChange={(e) => setCorrections((s) => ({ ...s, [key]: e.target.value }))}
                      maxLength={500}
                      rows={2}
                      className="mt-1 w-full rounded-lg border border-input bg-background px-3 py-2 text-sm"
                    />
                    <p className="mt-1 text-xs text-muted-foreground">
                      A correção não muda o pedido sozinha: a loja confere e aplica.
                    </p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button
                        type="submit"
                        className={primaryBtn}
                        disabled={confirmM.isPending || correction.trim().length < 2}
                      >
                        Enviar correção
                      </button>
                      <button
                        type="button"
                        className={outlineBtn}
                        onClick={() => setCorrecting(null)}
                      >
                        Voltar
                      </button>
                    </div>
                  </form>
                ) : (
                  <div className="mt-3 flex flex-wrap gap-2">
                    <button
                      type="button"
                      className={primaryBtn}
                      disabled={confirmM.isPending}
                      onClick={() => confirmM.mutate({ requestId: req.id, confirmed: true })}
                    >
                      <Check className="size-4" aria-hidden /> Está correto, confirmar
                    </button>
                    <button type="button" className={outlineBtn} onClick={() => setCorrecting(key)}>
                      Precisa corrigir
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </section>
      )}

      {/* Substituições aguardando decisão */}
      {!actionsUnavailable && pendingSubs.length > 0 && (
        <section
          className="mt-5 rounded-xl border border-primary/40 bg-primary/5 p-4 print:hidden"
          aria-label="Substituição aguardando decisão"
        >
          <h3 className="font-semibold">Item faltando: você aprova a troca?</h3>
          {pendingSubs.map((s) => {
            const diff = substitutionPriceDifference(s);
            const removal = s.action === "removal" || !s.substitute;
            return (
              <div key={s.id} className="mt-3 rounded-lg border border-border bg-card p-3">
                <p className="text-sm">
                  {removal ? (
                    <>
                      Remover <strong>{s.original.name ?? "o item"}</strong> do pedido
                      {s.original.unitPrice !== null && ` (${formatBRL(s.original.unitPrice)})`}
                    </>
                  ) : (
                    <>
                      <span className="line-through">{s.original.name ?? "Item original"}</span>
                      {s.original.unitPrice !== null &&
                        ` (${formatBRL(s.original.unitPrice)})`} →{" "}
                      <strong>{s.substitute?.name ?? "item substituto"}</strong>
                      {s.substitute?.variantName && ` · ${s.substitute.variantName}`}
                      {s.substitute?.unitPrice != null && ` (${formatBRL(s.substitute.unitPrice)})`}
                    </>
                  )}
                </p>
                {diff === null ? (
                  <p className="mt-1 text-sm text-muted-foreground">
                    A diferença de preço ainda não foi informada pela loja; a aprovação fica
                    liberada quando o valor estiver aqui.
                  </p>
                ) : diff !== 0 ? (
                  <p className="mt-1 text-sm text-muted-foreground">
                    Diferença de {formatBRL(Math.abs(diff))} {diff > 0 ? "a mais" : "a menos"}, só
                    se você aprovar. O total não muda sem a sua decisão.
                  </p>
                ) : (
                  <p className="mt-1 text-sm text-muted-foreground">Sem diferença de preço.</p>
                )}
                {diff !== null && diff > 0 && (
                  <label className="mt-3 flex items-start gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={!!ackDiff[s.id]}
                      onChange={(e) =>
                        setAckDiff((prev) => ({ ...prev, [s.id]: e.target.checked }))
                      }
                      className="mt-0.5 size-4"
                    />
                    Aceito pagar {formatBRL(diff)} a mais por esta troca.
                  </label>
                )}
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    className={primaryBtn}
                    disabled={decideM.isPending || diff === null || (diff > 0 && !ackDiff[s.id])}
                    onClick={() => decideM.mutate({ substitutionId: s.id, decision: "approved" })}
                  >
                    <Check className="size-4" aria-hidden />{" "}
                    {removal ? "Aprovar remoção" : "Aprovar troca"}
                  </button>
                  <button
                    type="button"
                    className={dangerBtn}
                    disabled={decideM.isPending}
                    onClick={() => decideM.mutate({ substitutionId: s.id, decision: "rejected" })}
                  >
                    <X className="size-4" aria-hidden /> Recusar
                  </button>
                </div>
              </div>
            );
          })}
        </section>
      )}
      {order.substitutions.some((x) => x.status === "pending" && !x.decisionRequired) && (
        <p className="mt-5 rounded-xl border border-border bg-accent px-4 py-3 text-sm text-accent-foreground print:hidden">
          Há item faltando e a loja segue a preferência de substituição que você registrou no
          pedido; nenhuma decisão sua é necessária agora.
        </p>
      )}
      {decidedSubs.length > 0 && (
        <section className="mt-5" aria-label="Substituições decididas">
          <h3 className="font-semibold">Substituições</h3>
          <ul className="mt-2 space-y-1 text-sm text-muted-foreground">
            {decidedSubs.map((s) => (
              <li key={s.id}>
                {s.action === "removal"
                  ? `Remoção de ${s.original.name ?? "item"}`
                  : `${s.original.name ?? "Item"} → ${s.substitute?.name ?? "substituto"}`}
                :{" "}
                {s.status === "approved"
                  ? "aprovada"
                  : s.status === "rejected"
                    ? "recusada"
                    : s.status}
                {formatDateTime(s.decidedAt) && ` em ${formatDateTime(s.decidedAt)}`}
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Itens, alterações de valor e totais (comprovante) */}
      <section className="mt-5" aria-label="Itens do pedido">
        <h3 className="font-semibold">Itens</h3>
        {order.items.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">
            Os itens deste pedido não vieram do servidor agora. Atualize ou fale com a loja pelo
            WhatsApp.
          </p>
        ) : (
          <ul className="mt-2 divide-y divide-border">
            {order.items.map((i) => (
              <li key={i.id} className="flex items-start justify-between gap-3 py-2.5 text-sm">
                <div className="min-w-0">
                  <p className="font-medium">
                    {i.quantity}× {i.name}
                    {i.variantName && (
                      <span className="text-muted-foreground"> · {i.variantName}</span>
                    )}
                    {i.brand && <span className="text-muted-foreground"> · {i.brand}</span>}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {i.saleMode === "weight"
                      ? [
                          i.estimatedGrams !== null &&
                            `≈${formatGrams(i.estimatedGrams)} pedidas por pacote`,
                          i.actualGrams !== null &&
                            `${formatGrams(i.actualGrams)} separadas por pacote`,
                          i.weightApprovalStatus?.toLowerCase() === "pending" &&
                            "peso aguardando sua confirmação",
                        ]
                          .filter(Boolean)
                          .join(" · ")
                      : i.unitPrice !== null
                        ? `${formatBRL(i.unitPrice)} cada`
                        : ""}
                  </p>
                </div>
                <span className="shrink-0 font-semibold">
                  {i.subtotal !== null ? formatBRL(i.subtotal) : "—"}
                </span>
              </li>
            ))}
          </ul>
        )}
        {values.changes.length > 0 && (
          <div
            className="mt-3 rounded-lg border border-border p-3"
            aria-label="Alterações de valor"
          >
            <h4 className="text-sm font-semibold">Alterações de valor</h4>
            <ul className="mt-2 space-y-1.5 text-sm text-muted-foreground">
              {values.changes.map((c) => (
                <li key={c.id} className="flex flex-wrap justify-between gap-2">
                  <span>
                    {c.label}
                    {c.status === "pending" && " — aguardando decisão, ainda não cobrado"}
                    {c.status === "rejected" && " — recusado, não cobrado"}
                    {c.status === "applied" &&
                      (c.includedInTotal === true
                        ? " — já no total"
                        : " — acerto confirmado pela loja")}
                  </span>
                  <span className="font-semibold text-foreground">
                    {c.amount === null
                      ? "valor a confirmar"
                      : `${c.amount > 0 ? "+" : c.amount < 0 ? "−" : ""}${formatBRL(Math.abs(c.amount))}`}
                  </span>
                </li>
              ))}
            </ul>
            {(values.pendingChangesTotal !== 0 || values.hasUnknownPendingChange) && (
              <p className="mt-2 text-xs text-muted-foreground">
                {values.hasUnknownPendingChange
                  ? "Há alteração pendente sem valor fechado: o total pode mudar após a sua decisão e a confirmação da loja."
                  : `Alterações pendentes somam ${formatBRL(values.pendingChangesTotal)} e ainda não estão cobradas.`}
              </p>
            )}
          </div>
        )}
        <dl className="mt-3 space-y-1 border-t border-border pt-3 text-sm">
          {order.subtotal !== null && (
            <div className="flex justify-between">
              <dt className="text-muted-foreground">Subtotal</dt>
              <dd>{formatBRL(order.subtotal)}</dd>
            </div>
          )}
          {order.discount !== null && order.discount > 0 && (
            <div className="flex justify-between">
              <dt className="text-muted-foreground">Desconto</dt>
              <dd>−{formatBRL(order.discount)}</dd>
            </div>
          )}
          {order.deliveryFee !== null && (
            <div className="flex justify-between">
              <dt className="text-muted-foreground">
                {order.fulfillment === "pickup" ? "Retirada" : "Entrega"}
              </dt>
              <dd>{order.deliveryFee === 0 ? "Grátis" : formatBRL(order.deliveryFee)}</dd>
            </div>
          )}
          <div className="flex justify-between text-base font-bold">
            <dt>Total</dt>
            <dd>{order.total !== null ? formatBRL(order.total) : "Não informado"}</dd>
          </div>
        </dl>
      </section>

      {/* Entrega/retirada e pagamento */}
      <div className="mt-5 grid gap-4 sm:grid-cols-2">
        <section aria-label={order.fulfillment === "pickup" ? "Retirada" : "Entrega"}>
          <h3 className="flex items-center gap-2 font-semibold">
            {order.fulfillment === "pickup" ? (
              <Store className="size-4 text-primary" aria-hidden />
            ) : (
              <Truck className="size-4 text-primary" aria-hidden />
            )}
            {order.fulfillment === "pickup"
              ? "Retirada na loja"
              : order.fulfillment === "delivery"
                ? "Entrega"
                : "Entrega/retirada"}
          </h3>
          <p className="mt-1 flex items-start gap-1.5 text-sm text-muted-foreground">
            <MapPin className="mt-0.5 size-4 shrink-0" aria-hidden />
            {order.fulfillment === "pickup"
              ? (pickupAddress ??
                "Endereço da loja não informado aqui; confirme pelo WhatsApp antes de sair.")
              : (order.deliveryAddress ?? "Endereço não informado neste pedido.")}
          </p>
          {timeline.scheduled && (
            <p className="mt-1 text-sm text-muted-foreground">
              Agendado: {timeline.scheduled.label}
            </p>
          )}
          {order.deliveryInstructions && (
            <p className="mt-1 text-sm text-muted-foreground">
              Instruções: {order.deliveryInstructions}
            </p>
          )}
          {order.customerNote && (
            <p className="mt-1 text-sm text-muted-foreground">
              Sua observação: {order.customerNote}
            </p>
          )}
          {(extras.customerName || extras.customerPhone) && (
            <p className="mt-1 text-sm text-muted-foreground">
              {[extras.customerName, extras.customerPhone].filter(Boolean).join(" · ")}
            </p>
          )}
        </section>
        <section aria-label="Pagamento">
          <h3 className="font-semibold">Pagamento</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            {order.paymentMethod
              ? (PAYMENT_METHOD_LABELS[order.paymentMethod] ?? order.paymentMethod)
              : "Forma de pagamento não informada"}
            {order.paymentStatus &&
              ` · ${PAYMENT_STATUS_LABELS[order.paymentStatus] ?? order.paymentStatus}`}
          </p>
          {extras.amountPaid !== undefined && (
            <p className="mt-1 text-sm text-muted-foreground">
              Pago: {formatBRL(extras.amountPaid)}
            </p>
          )}
          {extras.amountRemaining !== undefined && extras.amountRemaining > 0 && (
            <p className="mt-1 text-sm text-muted-foreground">
              Falta pagar: {formatBRL(extras.amountRemaining)}
            </p>
          )}
          {extras.changeFor !== undefined && (
            <p className="mt-1 text-sm text-muted-foreground">
              Troco para {formatBRL(extras.changeFor)}
            </p>
          )}
          {order.paymentStatus !== "paid" && isOrderInProgress(order) && (
            <p className="mt-1 text-xs text-muted-foreground">
              Pagamento presencial é confirmado pela loja; nada é cobrado por esta tela.
            </p>
          )}
        </section>
      </div>

      {/* Ações */}
      <div className="mt-6 flex flex-wrap gap-2 print:hidden">
        {order.items.length > 0 && (
          <button
            type="button"
            className={primaryBtn}
            onClick={() => onRepurchaseOpen(!repurchaseOpen)}
          >
            <RotateCcw className="size-4" aria-hidden /> Comprar de novo
          </button>
        )}
        <a href={whatsappHref} target="_blank" rel="noopener noreferrer" className={outlineBtn}>
          <MessageCircle className="size-4" aria-hidden /> Falar com a loja
        </a>
        <button type="button" className={outlineBtn} onClick={() => window.print()}>
          <Printer className="size-4" aria-hidden /> Imprimir comprovante
        </button>
        <button
          type="button"
          className={outlineBtn}
          onClick={() => {
            void navigator.clipboard
              ?.writeText(orderNumber(order))
              .then(() => toast.success("Número do pedido copiado."))
              .catch(() => toast.error("Não foi possível copiar."));
          }}
        >
          <Copy className="size-4" aria-hidden /> Copiar número
        </button>
      </div>

      {repurchaseOpen && <RepurchasePanel order={order} onClose={() => onRepurchaseOpen(false)} />}

      {/* Cancelamento: solicitação registrada, desfecho da loja/servidor */}
      {!actionsUnavailable && order.status !== "cancelled" && (
        <section className="mt-6 print:hidden" aria-label="Cancelar pedido">
          {cancellationPending ? (
            <p className="rounded-xl border border-border bg-accent px-4 py-3 text-sm text-accent-foreground">
              Cancelamento solicitado
              {formatDateTime(extras.cancellation?.createdAt) &&
                ` em ${formatDateTime(extras.cancellation?.createdAt)}`}
              {extras.cancellation?.reason && ` — motivo: ${extras.cancellation.reason}`}. A loja
              ainda precisa decidir; o andamento acima mostra o resultado.
            </p>
          ) : (
            <>
              {extras.cancellation?.status?.toLowerCase() === "rejected" && (
                <p className="mb-3 rounded-xl border border-border bg-accent px-4 py-3 text-sm text-accent-foreground">
                  A loja não aprovou o cancelamento anterior
                  {extras.cancellation.reason &&
                    ` (motivo registrado: ${extras.cancellation.reason})`}
                  . Fale com a loja pelo WhatsApp se ainda precisar.
                </p>
              )}
              {canRequestCancel ? (
                cancelOpen ? (
                  <form
                    className="rounded-xl border border-destructive/40 p-4"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (cancelReason.trim().length >= 3) cancelM.mutate();
                    }}
                  >
                    <h3 className="font-semibold">Solicitar cancelamento</h3>
                    <p className="mt-1 text-sm text-muted-foreground">
                      {extras.actions?.cancellationMode === "store_review"
                        ? "A solicitação fica registrada e a loja decide (separação ou pagamento já capturado). Você acompanha o resultado aqui."
                        : cancel.allowed
                          ? "Antes da separação, o cancelamento é confirmado na hora pelo servidor, salvo pagamento online já capturado (aí a loja decide o estorno)."
                          : "A separação já começou: a solicitação fica registrada e a loja decide. Você acompanha o resultado aqui."}
                    </p>
                    <label
                      className="mt-3 block text-sm font-medium"
                      htmlFor={`cancel-${order.id}`}
                    >
                      Motivo
                    </label>
                    <textarea
                      id={`cancel-${order.id}`}
                      value={cancelReason}
                      onChange={(e) => setCancelReason(e.target.value)}
                      maxLength={500}
                      rows={3}
                      placeholder="Ex.: comprei por engano, endereço errado..."
                      className="mt-1 w-full rounded-lg border border-input bg-background px-3 py-2 text-sm"
                    />
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button
                        type="submit"
                        className={dangerBtn}
                        disabled={cancelM.isPending || cancelReason.trim().length < 3}
                      >
                        Enviar solicitação
                      </button>
                      <button
                        type="button"
                        className={outlineBtn}
                        onClick={() => setCancelOpen(false)}
                      >
                        Voltar
                      </button>
                    </div>
                  </form>
                ) : (
                  <button type="button" className={dangerBtn} onClick={() => setCancelOpen(true)}>
                    <X className="size-4" aria-hidden /> Solicitar cancelamento
                  </button>
                )
              ) : (
                isOrderInProgress(order) && (
                  <p className="text-sm text-muted-foreground">
                    {cancel.message} Fale com a loja pelo WhatsApp.
                  </p>
                )
              )}
            </>
          )}
        </section>
      )}

      {/* Avaliação: uma por pedido, depois da entrega */}
      {!actionsUnavailable && order.status === "delivered" && (
        <section className="mt-6 print:hidden" aria-label="Avaliar pedido">
          <h3 className="font-semibold">
            {order.review ? "Sua avaliação" : "Como foi este pedido?"}
          </h3>
          {order.review ? (
            <>
              <p
                className="mt-2 flex gap-1"
                aria-label={`Você avaliou com ${order.review.rating} de 5 estrelas`}
              >
                {[1, 2, 3, 4, 5].map((n) => (
                  <Star
                    key={n}
                    aria-hidden
                    className={`size-6 ${
                      n <= (order.review?.rating ?? 0)
                        ? "fill-primary text-primary"
                        : "text-muted-foreground"
                    }`}
                  />
                ))}
              </p>
              {order.review.comment && (
                <p className="mt-2 text-sm text-muted-foreground">“{order.review.comment}”</p>
              )}
              <p className="mt-1 text-xs text-muted-foreground">
                Avaliação registrada
                {formatDateTime(order.review.createdAt) &&
                  ` em ${formatDateTime(order.review.createdAt)}`}
                ; é uma por pedido.
              </p>
            </>
          ) : (
            <>
              <div
                className="mt-2 flex gap-1"
                role="radiogroup"
                aria-label="Nota de 1 a 5 estrelas"
              >
                {[1, 2, 3, 4, 5].map((n) => (
                  <button
                    key={n}
                    type="button"
                    role="radio"
                    aria-checked={stars === n}
                    aria-label={`${n} estrela${n > 1 ? "s" : ""}`}
                    onClick={() => setStars(n)}
                    className="rounded-md p-1.5 hover:bg-accent"
                  >
                    <Star
                      className={`size-6 ${n <= stars ? "fill-primary text-primary" : "text-muted-foreground"}`}
                      aria-hidden
                    />
                  </button>
                ))}
              </div>
              <label className="mt-2 block text-sm font-medium" htmlFor={`rate-${order.id}`}>
                Comentário (opcional)
              </label>
              <textarea
                id={`rate-${order.id}`}
                value={comment}
                onChange={(e) => setComment(e.target.value)}
                maxLength={500}
                rows={2}
                placeholder="O que achou da separação, entrega/retirada e produtos?"
                className="mt-1 w-full rounded-lg border border-input bg-background px-3 py-2 text-sm"
              />
              <button
                type="button"
                className={`${primaryBtn} mt-3`}
                disabled={rateM.isPending || stars < 1}
                onClick={() => rateM.mutate()}
              >
                Enviar avaliação
              </button>
            </>
          )}
        </section>
      )}
      {isOrderHistory(order) && order.status === "cancelled" && (
        <p className="mt-6 text-sm text-muted-foreground print:hidden">
          Pedido cancelado
          {formatDateTime(order.cancelledAt) && ` em ${formatDateTime(order.cancelledAt)}`}. Você
          ainda pode comprar os itens de novo pelos preços atuais.
        </p>
      )}
    </article>
  );
}

// ---------------------------------------------------------------------------
// Recompra com preços atuais do catálogo (buildRepurchase do core)
// ---------------------------------------------------------------------------

const UNAVAILABLE_LABELS: Record<string, string> = {
  not_found: "Fora do catálogo atual",
  inactive: "Produto desativado na loja",
  out_of_stock: "Esgotado no momento",
  variant_not_found: "Variação não existe mais",
  variant_unavailable: "Variação esgotada",
  sale_mode_changed: "Forma de venda mudou (unidade/peso); confira na loja",
  missing_weight: "Peso do pedido não registrado",
  invalid_price: "Preço atual não informado",
};

function RepurchasePanel({ order, onClose }: { order: CustomerOrder; onClose: () => void }) {
  const { products, byId, ready } = useCatalog();
  useEnsureProducts(order.items.map((i) => i.productId));
  const { add, setDrawerOpen } = useCart();
  const [qty, setQty] = useState<Record<string, number>>({});
  const [excluded, setExcluded] = useState<Record<string, boolean>>({});
  useEffect(() => {
    setQty({});
    setExcluded({});
  }, [order.id]);

  // Quantidade editada entra como novo pedido-fonte: o core recalcula preço
  // atual, estoque, peso e linha de carrinho (nada de preço do navegador).
  const result = useMemo(() => {
    if (!ready) return null;
    const items = order.items.map((i) => ({ ...i, quantity: qty[i.id] ?? i.quantity }));
    return buildRepurchase({ items }, products);
  }, [ready, order, products, qty]);

  const lines = (result?.lines ?? []).map((l) => {
    // Comparável honesto com a quantidade editada: preço do pedido
    // (unitário snapshot, ou subtotal/qtd original no peso) × qtd escolhida.
    const chosenQty = qty[l.sourceItem.id] ?? l.sourceItem.quantity;
    const originalUnit =
      l.sourceItem.unitPrice ??
      (l.originalLineTotal != null && l.sourceItem.quantity > 0
        ? l.originalLineTotal / l.sourceItem.quantity
        : null);
    const originalComparable =
      originalUnit != null ? Math.round(originalUnit * chosenQty * 100) / 100 : null;
    return {
      ...l,
      selected: l.available && !excluded[l.sourceItem.id],
      originalComparable,
      comparableDifference:
        l.currentLineTotal != null && originalComparable != null
          ? Math.round((l.currentLineTotal - originalComparable) * 100) / 100
          : null,
    };
  });
  const selected = lines.filter((l) => l.selected);
  const selection = repurchaseSelectionSummary(
    lines.map((l) => ({
      selected: l.selected,
      available: l.available,
      currentLineTotal: l.currentLineTotal,
      originalLineTotal: l.originalComparable,
    })),
  );
  const currentTotal = selection.currentTotal;

  const confirm = () => {
    let added = 0;
    for (const l of selected) {
      if (!l.cartLine) continue;
      const product = byId(l.cartLine.id);
      if (!product) continue;
      // Conta só o que entrou de fato (teto de estoque/carrinho pode barrar).
      const addedQty = add(product, {
        ...(l.cartLine.variantId ? { variantId: l.cartLine.variantId } : {}),
        ...(l.cartLine.saleMode ? { saleMode: l.cartLine.saleMode } : {}),
        qty: l.cartLine.qty,
        silent: true,
      });
      if (addedQty > 0) added++;
    }
    if (!added) {
      toast.error("Nenhum item disponível para adicionar agora.");
      return;
    }
    onClose();
    toast.success(`${added} produto(s) adicionados ao carrinho pelos preços atuais.`, {
      action: { label: "Ver carrinho", onClick: () => setDrawerOpen(true) },
    });
  };

  return (
    <section
      className="mt-6 rounded-xl border border-border bg-background p-4 print:hidden"
      aria-label="Comprar de novo"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">Comprar de novo — preços de hoje</h3>
        <button type="button" className={outlineBtn} onClick={onClose}>
          Fechar
        </button>
      </div>
      <p className="mt-1 text-sm text-muted-foreground">
        Confira o preço atual de cada item antes de adicionar. O checkout reconfirma os preços no
        servidor; nada é cobrado agora.
      </p>
      {result && lines.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
          <span>
            {selection.selectedCount} escolhido(s)
            {selection.unavailableCount > 0 &&
              ` · ${selection.unavailableCount} indisponível(is) hoje (ficam fora)`}
          </span>
          <button type="button" className={outlineBtn} onClick={() => setExcluded({})}>
            Escolher todos disponíveis
          </button>
          <button
            type="button"
            className={outlineBtn}
            onClick={() =>
              setExcluded(Object.fromEntries(lines.map((l) => [l.sourceItem.id, true])))
            }
          >
            Desmarcar todos
          </button>
        </div>
      )}
      {!ready || !result ? (
        <Loading label="Carregando preços atuais..." className="mt-4" />
      ) : lines.length === 0 ? (
        <p className="mt-3 text-sm text-muted-foreground">
          Este pedido não trouxe itens para repetir. Fale com a loja pelo WhatsApp.
        </p>
      ) : (
        <>
          <ul className="mt-3 divide-y divide-border">
            {lines.map((l) => {
              const item = l.sourceItem;
              const q = qty[item.id] ?? item.quantity;
              return (
                <li key={item.id} className="flex flex-wrap items-center gap-3 py-3 text-sm">
                  <input
                    type="checkbox"
                    checked={l.selected}
                    disabled={!l.available}
                    onChange={(e) => setExcluded((s) => ({ ...s, [item.id]: !e.target.checked }))}
                    aria-label={`Incluir ${item.name} na recompra`}
                    className="size-4"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="font-medium">
                      {item.name}
                      {item.variantName && (
                        <span className="text-muted-foreground"> · {item.variantName}</span>
                      )}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {!l.available
                        ? (UNAVAILABLE_LABELS[l.unavailableReason ?? ""] ??
                          "Indisponível no momento")
                        : [
                            l.currentPrice !== null &&
                              `Hoje: ${formatBRL(l.currentPrice)}${l.priceBasis === "kg" ? "/kg" : ""}`,
                            l.includedGrams !== null && `≈${formatGrams(l.includedGrams)}`,
                            l.quantityAdjusted && "quantidade ajustada ao estoque/peso atual",
                            l.variantUnverified && "variação a confirmar no carrinho",
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                      {l.originalComparable !== null &&
                        ` · no pedido (mesma qtd): ${formatBRL(l.originalComparable)}`}
                      {l.comparableDifference !== null && l.comparableDifference !== 0 && (
                        <span
                          className={
                            l.comparableDifference > 0 ? "text-destructive" : "text-primary"
                          }
                        >
                          {" "}
                          ({l.comparableDifference > 0 ? "+" : "−"}
                          {formatBRL(Math.abs(l.comparableDifference))} na linha)
                        </span>
                      )}
                      {l.comparableDifference === 0 && " · mesmo preço do pedido"}
                    </p>
                  </div>
                  <div className="flex items-center rounded-lg border border-border">
                    <button
                      type="button"
                      aria-label={`Diminuir ${item.name}`}
                      className="min-h-9 px-2.5 disabled:opacity-40"
                      disabled={!l.available || q <= 1}
                      onClick={() => setQty((s) => ({ ...s, [item.id]: Math.max(1, q - 1) }))}
                    >
                      −
                    </button>
                    <span className="w-8 text-center" aria-label={`Quantidade de ${item.name}`}>
                      {q}
                    </span>
                    <button
                      type="button"
                      aria-label={`Aumentar ${item.name}`}
                      className="min-h-9 px-2.5 disabled:opacity-40"
                      disabled={!l.available || q >= 99}
                      onClick={() => setQty((s) => ({ ...s, [item.id]: Math.min(99, q + 1) }))}
                    >
                      +
                    </button>
                  </div>
                  <span className="w-24 text-right font-semibold">
                    {l.available && l.currentLineTotal !== null
                      ? formatBRL(l.currentLineTotal)
                      : "—"}
                  </span>
                </li>
              );
            })}
          </ul>
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm">
              Total pelos preços atuais: <strong>{formatBRL(currentTotal)}</strong>
              <span className="text-muted-foreground"> (sem entrega; confira no carrinho)</span>
              {selection.priceDifference !== null && selection.priceDifference !== 0 && (
                <span className="block text-xs text-muted-foreground">
                  {selection.priceDifference > 0 ? "Subiu" : "Caiu"}{" "}
                  {formatBRL(Math.abs(selection.priceDifference))} em relação aos itens escolhidos
                  no pedido original (mesmas quantidades).
                </span>
              )}
              {selection.priceDifference === 0 && selected.length > 0 && (
                <span className="block text-xs text-muted-foreground">
                  Mesmo total dos itens escolhidos no pedido original.
                </span>
              )}
            </p>
            <button
              type="button"
              className={primaryBtn}
              disabled={!selected.length}
              onClick={confirm}
            >
              Adicionar {selected.length} item(ns) ao carrinho
            </button>
          </div>
        </>
      )}
    </section>
  );
}
