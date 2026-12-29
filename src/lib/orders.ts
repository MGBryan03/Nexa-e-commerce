/**
 * Histórico de pedidos — PENDENTE DE INTEGRAÇÃO com servidor.
 * Por enquanto o pedido enviado pelo WhatsApp é guardado apenas neste navegador,
 * para alimentar "Minha Despensa". Trocar estas funções por chamadas reais
 * quando houver contas de cliente e banco de dados.
 */
export type OrderItem = { productId: string; name: string; price: number; qty: number };
export type Order = { id: string; createdAt: string; items: OrderItem[]; total: number };

const KEY = "mercado-matos-orders";

export function getOrders(): Order[] {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as Order[]) : [];
  } catch {
    return [];
  }
}

export function getLastOrder(): Order | null {
  return getOrders()[0] ?? null;
}

export function saveOrder(order: Omit<Order, "id" | "createdAt">) {
  const full: Order = { ...order, id: String(Date.now()), createdAt: new Date().toISOString() };
  try {
    localStorage.setItem(KEY, JSON.stringify([full, ...getOrders()].slice(0, 20)));
  } catch {
    /* ignore */
  }
  return full;
}

export type RepurchaseLine = {
  item: OrderItem;
  status: "ok" | "price-up" | "price-down" | "unavailable";
  currentPrice?: number;
};

export function compareWithCatalog(
  items: OrderItem[],
  find: (id: string) => { price: number } | undefined,
): RepurchaseLine[] {
  return items.map((item) => {
    const p = find(item.productId);
    if (!p) return { item, status: "unavailable" };
    const status = p.price > item.price ? "price-up" : p.price < item.price ? "price-down" : "ok";
    return { item, status, currentPrice: p.price };
  });
}
