/**
 * @deprecated Fase 26 — shim de compatibilidade, SEM localStorage.
 *
 * A fonte da verdade dos pedidos é o servidor:
 * `listMyOrders`/`getMyOrder` em `@/lib/my-orders.functions` (tela
 * `/meus-pedidos`, componente `MyOrders`) e, para a Minha Despensa,
 * `usePantryOrders` em `@/lib/pantry` (pedidos da conta no banco).
 *
 * Antes este módulo guardava uma cópia do pedido no navegador
 * (`mercado-matos-orders`) que duplicava o pedido já registrado no
 * servidor pelo checkout e podia divergir dele (status/preço/total).
 * Essa duplicidade local foi removida: nada aqui lê nem grava
 * localStorage. A chave antiga, se existir no aparelho, fica órfã e
 * ignorada (não é apagada silenciosamente nem usada como fonte).
 *
 * Usos restantes (não migrados nesta fase, por desenho):
 * - `CheckoutScheduler` ainda chama `saveOrder` após registrar o pedido
 *   no servidor: virou no-op, o comprovante/token vêm da resposta real.
 * - `pantry.ts` ainda mescla `getOrders()` em `usePantryOrders`: recebe
 *   sempre `[]`, então a despensa usa só os pedidos do servidor (conta);
 *   visitante não tem mais histórico local de pedidos na despensa — a
 *   despensa em si (`pantry_items`/local do visitante) não muda.
 * - `minha-despensa.tsx` usa `compareWithCatalog` (puro, sem storage)
 *   para a recompra da despensa; a recompra de Meus Pedidos usa
 *   `buildRepurchase` de `@/lib/my-orders-core`.
 * - `src/types/domain.ts` reexporta os tipos legados abaixo.
 */
export type OrderItem = { productId: string; name: string; price: number; qty: number };
export type Order = { id: string; createdAt: string; items: OrderItem[]; total: number };

/** @deprecated Pedidos vêm do servidor (Fase 26); sempre vazio. */
export function getOrders(): Order[] {
  return [];
}

/** @deprecated Pedidos vêm do servidor (Fase 26); sempre `null`. */
export function getLastOrder(): Order | null {
  return null;
}

/**
 * @deprecated No-op: o pedido já foi registrado no servidor pelo
 * checkout; não grava cópia local. Devolve o formato legado só para
 * compatibilidade de tipo com quem ainda chama.
 */
export function saveOrder(order: Omit<Order, "id" | "createdAt">): Order {
  return { ...order, id: "", createdAt: new Date().toISOString() };
}

export type RepurchaseLine = {
  item: OrderItem;
  status: "ok" | "price-up" | "price-down" | "unavailable";
  currentPrice?: number;
};

/**
 * Comparação pura item × catálogo atual, mantida para a Minha Despensa.
 * Não lê storage; preço atual vem de quem chama (catálogo do servidor).
 */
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
