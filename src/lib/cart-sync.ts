/** Carrinho salvo na conta (protegido pelas regras de acesso: cada cliente só vê o seu). */
import { supabase } from "@/integrations/supabase/client";
import type { CartLine } from "@/lib/cart-core";

export async function fetchAccountCart(): Promise<CartLine[]> {
  const { data, error } = await supabase.from("cart_items").select("product_id, qty");
  if (error) throw error;
  return data.map((r) => ({ id: r.product_id, qty: r.qty }));
}

/**
 * Grava o estado completo: atualiza/insere as linhas atuais e apaga as que saíram.
 * A tabela ainda não tem variação/modo de venda: linhas com variantId ou por
 * peso não são enviadas (ficam no aparelho) para não colidir nem perder dados.
 */
export async function pushAccountCart(userId: string, lines: CartLine[], removedIds: string[]) {
  const syncable = lines.filter((l) => !l.variantId && l.saleMode !== "weight");
  if (syncable.length) {
    const { error } = await supabase.from("cart_items").upsert(
      syncable.map((l) => ({ user_id: userId, product_id: l.id, qty: l.qty })),
      { onConflict: "user_id,product_id" },
    );
    if (error) throw error;
  }
  if (removedIds.length) {
    const { error } = await supabase
      .from("cart_items")
      .delete()
      .eq("user_id", userId)
      .in("product_id", removedIds);
    if (error) throw error;
  }
}
