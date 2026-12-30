export type Product = {
  id: string;
  name: string;
  brand: string;
  price: number;
  oldPrice?: number;
  unit: string;
  category: string;
  emoji: string;
  /** Foto do produto (https). Ausente = ilustração padrão da loja. */
  imageUrl?: string;
  slug?: string;
  images?: string[];
  details?: Partial<
    Record<
      | "manufacturer"
      | "subcategory"
      | "short_description"
      | "description"
      | "net_content"
      | "ingredients"
      | "nutrition"
      | "allergens"
      | "origin"
      | "storage_info"
      | "notes",
      string
    >
  >;
  packQty?: number;
  relatedIds?: string[];
  /** Atributos alimentares: true = verificado; ausente = desconhecido. */
  glutenFree?: boolean;
  lactoseFree?: boolean;
  vegan?: boolean;
  organic?: boolean;
  highProtein?: boolean;
  /**
   * Estoque comercial exibível: floor do disponível (físico −
   * reservado − bloqueado) calculado no servidor (0037);
   * null/ausente = desconhecido (não controlado), 0 = esgotado.
   * Nunca é o físico puro quando há reserva/bloqueio.
   */
  stock?: number | null;
  /** Disponível comercial exato (fracionado p/ peso); null = desconhecido. */
  availableQty?: number | null | undefined;
  /** Estado comercial: desconhecido ≠ indisponível. */
  stockState?: "available" | "out_of_stock" | "unknown" | undefined;
  /** Carimbo da disponibilidade (invalidação de cache). */
  availabilityUpdatedAt?: string | undefined;
  /** Última atualização real no banco (lastmod/SEO); ausente = desconhecida. */
  updatedAt?: string | undefined;
  /**
   * Fase 17 (catálogo profissional / white-label) — todos opcionais:
   * ausente = venda por unidade, como antes. Leitura tolerante a
   * snake_case em `@/lib/product-sale`.
   */
  subcategory?: string | undefined;
  categoryName?: string | undefined;
  storeId?: string | undefined;
  sku?: string | undefined;
  ean?: string | undefined;
  externalId?: string | undefined;
  /** Peso líquido da embalagem / volume, valor+unidade e convertidos. */
  weightValue?: number | undefined;
  weightUnit?: "mg" | "g" | "kg" | undefined;
  weightGrams?: number | undefined;
  volumeValue?: number | undefined;
  volumeUnit?: "ml" | "l" | undefined;
  volumeMl?: number | undefined;
  /** "weight" = venda fracionada por peso; ausente/"unit" = por unidade. */
  saleMode?: SaleMode | undefined;
  /** Preço por kg no modo peso (ausente = usa `price` como preço/kg). */
  pricePerKg?: number | undefined;
  /** Incremento de peso selecionável (g); padrão 100 g. */
  weightStepGrams?: number | undefined;
  minIncrementGrams?: number | undefined;
  /** Peso padrão/mínimo selecionável (g). */
  defaultGrams?: number | undefined;
  minWeightGrams?: number | undefined;
  maxWeightGrams?: number | undefined;
  /** Tolerância de peso sem confirmação (%); padrão 0. */
  weightTolerancePercent?: number | undefined;
  variants?: ProductVariant[] | undefined;
  /** Vendas/popularidade (ex.: unidades vendidas) p/ ordenação "Mais vendidos"; ausente = sem dado. */
  popularity?: number | undefined;
  /** Ausente/"active" = visível; "inactive"/"archived" = fora da busca e da vitrine. */
  status?: "active" | "inactive" | "archived" | undefined;
};

export type SaleMode = "unit" | "weight";

/** Variação do produto (embalagem/tamanho) com preço e estoque próprios. */
export type ProductVariant = {
  id: string;
  name: string;
  price?: number | undefined;
  oldPrice?: number | undefined;
  pricePerKg?: number | undefined;
  stock?: number | null | undefined;
  availableQty?: number | null | undefined;
  stockState?: "available" | "out_of_stock" | "unknown" | undefined;
  availabilityUpdatedAt?: string | undefined;
  minStock?: number | undefined;
  sku?: string | undefined;
  ean?: string | undefined;
  packaging?: string | undefined;
  sizeLabel?: string | undefined;
  imageUrl?: string | undefined;
  status?: "active" | "inactive" | "archived" | undefined;
  active?: boolean | undefined;
  externalId?: string | undefined;
  weightGrams?: number | undefined;
  volumeMl?: number | undefined;
};

/** Marca da loja (tenant white-label) vinda da tabela `stores`. */
export type StoreBranding = {
  id: string;
  slug: string;
  name: string;
  logoUrl?: string | undefined;
  primaryColor?: string | undefined;
  contactWhatsapp?: string | undefined;
  contactEmail?: string | undefined;
  address?: string | undefined;
  /** 0036/0037: pausa de pedidos novos + mensagem ao cliente. */
  ordersPaused?: boolean | undefined;
  ordersPausedMessage?: string | undefined;
  /** 0037: estado efetivo da loja (reabertura vencida já conta aberta). */
  operationState?: "open" | "restricted" | "temporarily_closed" | "maintenance" | undefined;
  pauseExpectedReturnAt?: string | undefined;
  pauseAutoReopenAt?: string | undefined;
  pauseResponsibleName?: string | undefined;
};

export type Category = { slug: string; name: string; emoji: string; storeId?: string };

/** Estado comercial do produto (desconhecido ≠ indisponível). */
export const stockStateOf = (p: {
  stock?: number | null | undefined;
  availableQty?: number | null | undefined;
  stockState?: Product["stockState"];
}): "available" | "out_of_stock" | "unknown" =>
  p.stockState ??
  (p.availableQty !== undefined
    ? p.availableQty == null
      ? "unknown"
      : p.availableQty > 0
        ? "available"
        : "out_of_stock"
    : p.stock == null
      ? "unknown"
      : p.stock > 0
        ? "available"
        : "out_of_stock");

/**
 * Produto pode ser adicionado ao carrinho? Esgotado comercial
 * (disponível 0) não; desconhecido pode, com confirmação no
 * checkout (política do banco) — nunca tratado como esgotado.
 */
export const isAvailable = (p: Product) => stockStateOf(p) !== "out_of_stock";

export type DietKey = "glutenFree" | "lactoseFree" | "vegan" | "organic" | "highProtein";

export const dietFilters: { key: DietKey; label: string; short: string }[] = [
  { key: "glutenFree", label: "Sem glúten", short: "Sem glúten" },
  { key: "lactoseFree", label: "Zero lactose", short: "Zero lactose" },
  { key: "vegan", label: "Vegano", short: "Vegano" },
  { key: "organic", label: "Orgânico", short: "Orgânico" },
  { key: "highProtein", label: "Fitness/proteico", short: "Proteico" },
];

export const formatBRL = (value: number) =>
  value.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
