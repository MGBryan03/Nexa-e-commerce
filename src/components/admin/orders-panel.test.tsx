import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { OrdersPanel, nextOpsStatuses } from "./OrdersPanel";

/**
 * Painel de pedidos: fechamento de substituição aprovada
 * (applied/removed), confirmação presencial, solicitação de
 * cancelamento do cliente e bloqueio de saída/entrega direta p/
 * delivery (logística). Server functions mockadas; core real.
 */

const listMock = vi.fn(async (..._args: unknown[]) => ({}));
const detailMock = vi.fn(async (..._args: unknown[]) => ({}));
const decideSubMock = vi.fn(async (..._args: unknown[]) => ({
  ok: true,
  status: "applied",
  price_diff_cents: 250,
  financial_action_required: true,
}));
const confirmPresencialMock = vi.fn(async (..._args: unknown[]) => ({
  ok: true,
  message: "Pagamento presencial confirmado.",
}));
const decideCancellationMock = vi.fn(async (..._args: unknown[]) => ({
  ok: true,
  data: { status: "approved" },
}));
const weightMock = vi.fn(async (..._args: unknown[]) => ({
  ok: false,
  error: "approval_required",
  status: "pending",
}));
const pickingMock = vi.fn(async (..._args: unknown[]) => ({ ok: true }));

vi.mock("@tanstack/react-start", () => ({
  useServerFn: (fn: unknown) => fn,
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    channel: () => ({
      on: () => ({ subscribe: () => ({ unsubscribe: () => undefined }) }),
    }),
    removeChannel: () => undefined,
  },
}));
vi.mock("@/lib/order-ops.functions", () => ({
  listOpsOrders: (...args: unknown[]) => listMock(...args),
  getOpsOrder: (...args: unknown[]) => detailMock(...args),
  listAssignees: async () => ({ items: [] }),
  transitionOpsOrder: vi.fn(async () => ({ ok: true })),
  updatePicking: (...args: unknown[]) => pickingMock(...args),
  requestSubstitution: vi.fn(async () => ({ ok: true })),
  decideSubstitution: (...args: unknown[]) => decideSubMock(...args),
  assignOrder: vi.fn(async () => ({ ok: true })),
  saveInternalNote: vi.fn(async () => ({ ok: true })),
}));
vi.mock("@/lib/admin.functions", () => ({
  registerActualWeight: (...args: unknown[]) => weightMock(...args),
  listAdminOrdersPage: async () => ({ items: [], total: 0, page: 1, pageSize: 25 }),
}));
vi.mock("@/lib/payment.functions", () => ({
  manualConfirmPresencial: (...args: unknown[]) => confirmPresencialMock(...args),
}));
vi.mock("@/lib/my-orders.functions", () => ({
  adminDecideCancellationRequest: (...args: unknown[]) => decideCancellationMock(...args),
}));

const ORDER_ID = "11111111-1111-4111-8111-111111111111";
const ITEM_ID = "22222222-2222-4222-8222-222222222222";
const SUB_ID = "33333333-3333-4333-8333-333333333333";
const CANCEL_ID = "44444444-4444-4444-8444-444444444444";

function detailFixture(overrides: Record<string, unknown> = {}) {
  return {
    order: {
      id: ORDER_ID,
      order_number: "1001",
      customer_name: "Cliente Teste",
      customer_phone: "11999990000",
      status: "ready_for_delivery",
      operational_status: "ready",
      operational_status_label: "Pronto",
      priority: "normal",
      assignee_id: null,
      assignee_name: null,
      fulfillment_type: "delivery",
      payment_method: "cash",
      payment_status: "pending",
      delivery_date: null,
      delivery_slot: null,
      total: 50,
      items_count: 1,
      items_quantity: 1,
      ops_version: 3,
      created_at: "2026-12-29T10:00:00.000Z",
      updated_at: null,
      delivery_address: "Rua Teste, 1",
      delivery_instructions: null,
      substitution_preference: "contact_me",
      notes: null,
      subtotal: 45,
      delivery_fee: 5,
      discount: 0,
      store_id: null,
    },
    items: [
      {
        id: ITEM_ID,
        order_id: ORDER_ID,
        product_id: "55555555-5555-4555-8555-555555555555",
        variant_id: null,
        product_name: "Queijo minas",
        product_brand: null,
        variant_name: null,
        quantity: 1,
        unit_price: 45,
        subtotal: 45,
        sale_mode: "weight",
        estimated_grams: 500,
        actual_grams: null,
        weight_approval_status: "not_required",
        sku: null,
        ean: null,
        department: "Frios",
        category_slug: "frios",
        stock: 10,
        picking: null,
      },
    ],
    substitutions: [
      {
        id: SUB_ID,
        order_id: ORDER_ID,
        order_item_id: ITEM_ID,
        original_product_id: null,
        substitute_product_id: "66666666-6666-4666-8666-666666666666",
        substitute_name: "Queijo padrão",
        status: "approved",
        reason: "Faltou",
        created_at: "2026-12-29T10:05:00.000Z",
        decided_at: "2026-12-29T10:10:00.000Z",
        preference: "contact_me",
        approved_action: "substitute",
        decision_source: "customer",
        price_diff_cents: 250,
        requires_financial_approval: true,
        financial_approved_at: null,
        substitute_qty: 1,
        original_qty: 1,
      },
    ],
    payments: [],
    payments_available: true,
    cancellation_requests: [
      {
        id: CANCEL_ID,
        status: "pending",
        reason: "Não vou estar em casa",
        request_source: "customer",
        decision_source: null,
        decision_reason: null,
        created_at: "2026-12-29T10:15:00.000Z",
        decided_at: null,
      },
    ],
    cancellation_requests_available: true,
    events: [],
    internal_note: "",
    suggestions_by_item: {},
    ops_migration_applied: true,
    picking_available: true,
    substitutions_available: true,
    events_available: true,
    ...overrides,
  };
}

function renderPanel() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  return render(<OrdersPanel initialOrderId={ORDER_ID} />, { wrapper });
}

beforeEach(() => {
  vi.clearAllMocks();
  listMock.mockResolvedValue({
    items: [],
    total: 0,
    truncated: false,
    ops_migration_applied: true,
    fulfillment_migration_applied: true,
    payment_migration_applied: true,
  });
  detailMock.mockResolvedValue(detailFixture());
  vi.spyOn(window, "confirm").mockReturnValue(true);
});

describe("nextOpsStatuses (entrega × retirada)", () => {
  it("delivery não oferece saída/entrega direta; retirada entrega no balcão", () => {
    expect(nextOpsStatuses("ready", "delivery")).not.toContain("out_for_delivery");
    expect(nextOpsStatuses("ready", "delivery")).not.toContain("delivered");
    expect(nextOpsStatuses("ready_for_delivery", "delivery")).not.toContain("out_for_delivery");
    expect(nextOpsStatuses("out_for_delivery", "delivery")).not.toContain("delivered");
    expect(nextOpsStatuses("ready", null)).not.toContain("delivered");
    expect(nextOpsStatuses("ready", "pickup")).toContain("delivered");
    expect(nextOpsStatuses("ready", "pickup")).not.toContain("out_for_delivery");
    expect(nextOpsStatuses("ready_for_pickup", "pickup")).toContain("delivered");
  });
});

describe("OrdersPanel — detalhe", () => {
  it("substituição approved tem Aplicar/Remover, diff visível e não trava", async () => {
    renderPanel();
    const apply = await screen.findByRole("button", { name: "Aplicar substituição" });
    const remove = screen.getByRole("button", { name: "Remover item" });
    // Cliente aprovou substituição: aplicar fecha; remover contradiz a aprovação.
    expect(remove).toBeDisabled();
    expect(screen.getByText(/diferença de \+R\$/)).toBeInTheDocument();
    // Diff ≠ 0 exige aprovação financeira explícita antes de aplicar.
    expect(apply).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/Diferença financeira aprovada/));
    expect(apply).toBeEnabled();
    fireEvent.click(apply);
    await waitFor(() =>
      expect(decideSubMock).toHaveBeenCalledWith({
        data: expect.objectContaining({
          substitution_id: SUB_ID,
          decision: "applied",
          financial_approved: true,
        }),
      }),
    );
    expect(await screen.findByText(/Ação financeira necessária/)).toBeInTheDocument();
  });

  it("presencial sem transação paga confirma recebimento com método pré-selecionado", async () => {
    renderPanel();
    const button = await screen.findByRole("button", { name: "Confirmar recebimento" });
    expect(screen.getByLabelText("Método presencial do recebimento")).toHaveValue("cash");
    fireEvent.click(button);
    await waitFor(() =>
      expect(confirmPresencialMock).toHaveBeenCalledWith({
        data: { order_id: ORDER_ID, method: "cash" },
      }),
    );
  });

  it("cancelamento do cliente aparece com aprovar/recusar", async () => {
    renderPanel();
    expect(await screen.findByText(/Não vou estar em casa/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Aprovar cancelamento" }));
    await waitFor(() =>
      expect(decideCancellationMock).toHaveBeenCalledWith({
        data: { request_id: CANCEL_ID, decision: "approved" },
      }),
    );
  });

  it("delivery pronto não oferece saída/entrega direta e explica a logística", async () => {
    renderPanel();
    expect(await screen.findByText(/atribua o entregador/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Saiu para entrega" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Entregue" })).not.toBeInTheDocument();
  });

  it("peso: confirmar registra gramas reais sem aprovar pelo cliente", async () => {
    renderPanel();
    const grams = await screen.findByLabelText("Peso real separado em gramas");
    fireEvent.change(grams, { target: { value: "620" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirmar item" }));
    await waitFor(() =>
      expect(weightMock).toHaveBeenCalledWith({
        data: { item_id: ITEM_ID, actual_grams: 620 },
      }),
    );
    expect(await screen.findByText(/aguardando aprovação do cliente/)).toBeInTheDocument();
  });
});
