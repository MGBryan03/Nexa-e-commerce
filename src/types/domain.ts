/**
 * Tipos de domínio do Mercado Matos, num só lugar.
 * Linhas do banco usam os tipos gerados (`Tables<...>`); os tipos de tela
 * (já convertidos para camelCase/number) vêm dos módulos que os produzem.
 */
import type { Tables } from "@/integrations/supabase/types";

export type {
  Product,
  Category,
  DietKey,
  ProductVariant,
  SaleMode,
  StoreBranding,
} from "@/data/products";
export type { CartItem } from "@/lib/cart";
export type { Address, AddressInput, Profile } from "@/lib/account";
export type { Order, OrderItem } from "@/lib/orders";
export type { DeliverySlot } from "@/lib/delivery";
export type { Subscription } from "@/lib/engagement";
export type { LoyaltyTx as LoyaltyTransaction } from "@/lib/loyalty";

/** Cliente = perfil do banco (o e-mail fica na sessão de login). */
export type Customer = Tables<"profiles">;

export type ProductRow = Tables<"products">;
export type ProductVariantRow = Tables<"product_variants">;
export type StoreRow = Tables<"stores">;
export type CategoryRow = Tables<"categories">;
export type AddressRow = Tables<"addresses">;
export type SubscriptionRow = Tables<"subscriptions">;
export type LoyaltyTransactionRow = Tables<"loyalty_transactions">;
