import { useCallback } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/lib/auth";
import { getOrders } from "@/lib/orders";
import {
  clampQty,
  mergePantry,
  type PantryEntry,
  type PantryOrder,
  type PantrySource,
} from "@/lib/pantry-core";

/**
 * Despensa: com conta, fica salva no servidor (cada cliente só vê a sua);
 * como visitante, fica neste aparelho e é levada para a conta ao entrar.
 */
const LOCAL_KEY = "mercado-matos-pantry";

function readLocal(): PantryEntry[] {
  try {
    return JSON.parse(localStorage.getItem(LOCAL_KEY) ?? "[]") as PantryEntry[];
  } catch {
    return [];
  }
}
function writeLocal(list: PantryEntry[]) {
  try {
    localStorage.setItem(LOCAL_KEY, JSON.stringify(list));
  } catch {
    /* sem espaço: ignora */
  }
}

async function loadPantry(userId: string | undefined): Promise<PantryEntry[]> {
  const local = readLocal();
  if (!userId) return local;
  if (local.length) {
    const { data: remote } = await supabase
      .from("pantry_items")
      .select("product_id, qty, source")
      .eq("user_id", userId);
    const merged = mergePantry(
      (remote ?? []).map((r) => ({
        productId: r.product_id,
        qty: r.qty,
        source: r.source as PantrySource,
      })),
      local,
    );
    const { error } = await supabase.from("pantry_items").upsert(
      merged.map((e) => ({
        user_id: userId,
        product_id: e.productId,
        qty: e.qty,
        source: e.source,
        updated_at: new Date().toISOString(),
      })),
    );
    if (!error) writeLocal([]);
  }
  const { data, error } = await supabase
    .from("pantry_items")
    .select("product_id, qty, source")
    .eq("user_id", userId)
    .order("created_at");
  if (error) throw error;
  return (data ?? []).map((r) => ({
    productId: r.product_id,
    qty: r.qty,
    source: r.source as PantrySource,
  }));
}

export function usePantry() {
  const { user, loading } = useAuth();
  const qc = useQueryClient();
  const key = ["pantry", user?.id ?? "guest"];
  const q = useQuery({ queryKey: key, queryFn: () => loadPantry(user?.id), enabled: !loading });

  const write = useMutation({
    mutationFn: async (
      op: { type: "set"; entries: PantryEntry[] } | { type: "remove"; productId: string },
    ) => {
      if (!user) {
        const cur = readLocal();
        if (op.type === "remove") writeLocal(cur.filter((e) => e.productId !== op.productId));
        else {
          const map = new Map(cur.map((e) => [e.productId, e]));
          for (const e of op.entries) map.set(e.productId, { ...e, qty: clampQty(e.qty) });
          writeLocal([...map.values()]);
        }
        return;
      }
      if (op.type === "remove") {
        const { error } = await supabase
          .from("pantry_items")
          .delete()
          .eq("user_id", user.id)
          .eq("product_id", op.productId);
        if (error) throw error;
      } else {
        const { error } = await supabase.from("pantry_items").upsert(
          op.entries.map((e) => ({
            user_id: user.id,
            product_id: e.productId,
            qty: clampQty(e.qty),
            source: e.source,
            updated_at: new Date().toISOString(),
          })),
        );
        if (error) throw error;
      }
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ["pantry"] }),
    onError: () => toast.error("Não foi possível salvar sua despensa. Tente novamente."),
  });

  const entries = q.data ?? [];
  const has = useCallback((id: string) => entries.some((e) => e.productId === id), [entries]);

  /** Adiciona sem diminuir a quantidade que já estiver salva. */
  const addMany = (items: { productId: string; qty?: number }[], source: PantrySource) => {
    const list = items.map((i) => {
      const cur = entries.find((e) => e.productId === i.productId);
      return {
        productId: i.productId,
        qty: Math.max(cur?.qty ?? 0, i.qty ?? 1),
        source: cur?.source ?? source,
      };
    });
    write.mutate(
      { type: "set", entries: list },
      {
        onSuccess: () =>
          toast.success(
            list.length === 1
              ? "Salvo na Minha Despensa"
              : `${list.length} produtos salvos na Minha Despensa`,
            { duration: 1800 },
          ),
      },
    );
  };

  return {
    entries,
    loading: loading || q.isLoading,
    signedIn: !!user,
    has,
    addMany,
    setQty: (e: PantryEntry, qty: number) =>
      write.mutate({ type: "set", entries: [{ ...e, qty }] }),
    remove: (productId: string) => write.mutate({ type: "remove", productId }),
  };
}

/** Pedidos do cliente: do servidor quando há conta, deste aparelho como visitante. */
export function usePantryOrders() {
  const { user, loading } = useAuth();
  return useQuery({
    queryKey: ["pantry-orders", user?.id ?? "guest"],
    enabled: !loading,
    queryFn: async (): Promise<PantryOrder[]> => {
      const local: PantryOrder[] = getOrders().map((o) => ({
        id: `local-${o.id}`,
        label: "Pedido pelo WhatsApp",
        createdAt: o.createdAt,
        total: o.total,
        items: o.items,
      }));
      if (!user) return local;
      const { data, error } = await supabase
        .from("orders")
        .select(
          "id, order_number, created_at, total, status, order_items(product_id, product_name, unit_price, quantity)",
        )
        .eq("user_id", user.id)
        .neq("status", "cancelled")
        .order("created_at", { ascending: false })
        .limit(30);
      if (error) throw error;
      const remote = (data ?? []).map((o) => ({
        id: o.id,
        label: `Pedido ${o.order_number}`,
        createdAt: o.created_at,
        total: Number(o.total),
        items: o.order_items.map((i) => ({
          productId: i.product_id,
          name: i.product_name,
          price: Number(i.unit_price),
          qty: i.quantity,
        })),
      }));
      return [...remote, ...local].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },
  });
}
