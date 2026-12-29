/** Regras puras da Minha Despensa (sem acesso a banco ou navegador). */
export type PantrySource = "catalog" | "order" | "recipe" | "subscription";
export type PantryEntry = { productId: string; qty: number; source: PantrySource };

/** Pedido no formato usado pela despensa (do servidor ou salvo neste aparelho). */
export type PantryOrder = {
  id: string;
  label: string;
  createdAt: string;
  total: number;
  items: { productId: string; name: string; price: number; qty: number }[];
};

export const LOW_STOCK_ALERT = 5;
export const MAX_PANTRY_QTY = 99;

export function clampQty(n: number) {
  return Math.max(1, Math.min(MAX_PANTRY_QTY, Math.round(n) || 1));
}

/** Junta duas listas mantendo a maior quantidade de cada produto. */
export function mergePantry(a: PantryEntry[], b: PantryEntry[]): PantryEntry[] {
  const map = new Map<string, PantryEntry>();
  for (const e of [...a, ...b]) {
    const cur = map.get(e.productId);
    if (!cur || e.qty > cur.qty) map.set(e.productId, { ...e, qty: clampQty(e.qty) });
  }
  return [...map.values()];
}

export type RunningOut = {
  productId: string;
  name: string;
  lastAt: string;
  avgDays: number;
  daysSince: number;
};

/**
 * "Pode estar acabando": só quando o cliente comprou o produto em pelo menos 2 pedidos
 * diferentes, e o tempo desde a última compra já passou do intervalo médio entre elas.
 * Nunca estima com uma única compra.
 */
export function runningOut(orders: PantryOrder[], now = new Date()): RunningOut[] {
  const dates = new Map<string, { name: string; at: number[] }>();
  for (const o of orders) {
    const t = new Date(o.createdAt).getTime();
    for (const i of o.items) {
      const cur = dates.get(i.productId) ?? { name: i.name, at: [] };
      if (!cur.at.includes(t)) cur.at.push(t);
      dates.set(i.productId, cur);
    }
  }
  const DAY = 86_400_000;
  const out: RunningOut[] = [];
  for (const [productId, { name, at }] of dates) {
    if (at.length < 2) continue;
    at.sort((x, y) => x - y);
    const avgDays = (at[at.length - 1]! - at[0]!) / DAY / (at.length - 1);
    if (avgDays < 1) continue;
    const daysSince = (now.getTime() - at[at.length - 1]!) / DAY;
    if (daysSince >= avgDays)
      out.push({
        productId,
        name,
        lastAt: new Date(at[at.length - 1]!).toISOString(),
        avgDays: Math.round(avgDays),
        daysSince: Math.floor(daysSince),
      });
  }
  return out.sort((a, b) => b.daysSince - b.avgDays - (a.daysSince - a.avgDays));
}
