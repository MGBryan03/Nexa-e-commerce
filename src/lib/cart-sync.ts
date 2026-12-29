/** Carrinho salvo na conta (protegido pelas regras de acesso: cada cliente só vê o seu). */
import { supabase } from "@/integrations/supabase/client";
import type { CartLine } from "@/lib/cart-core";

export async function fetchAccountCart(): Promise<CartLine[]> {
  const { data, error } = await supabase.from("cart_items").select("product_id, qty");
  if (error) throw error;
  return data.map((r) => ({ id: r.product_id, qty: r.qty }));
}

/** Grava o estado completo: atualiza/insere as linhas atuais e apaga as que saíram. */
export async function pushAccountCart(userId: string, lines: CartLine[], removedIds: string[]) {
  if (lines.length) {
    const { error } = await supabase.from("cart_items").upsert(
      lines.map((l) => ({ user_id: userId, product_id: l.id, qty: l.qty })),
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
