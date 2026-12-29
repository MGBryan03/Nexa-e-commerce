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
  details?: Partial<Record<"manufacturer" | "subcategory" | "short_description" | "description" | "net_content" | "ingredients" | "nutrition" | "allergens" | "origin" | "storage_info" | "notes", string>>;
  packQty?: number;
  relatedIds?: string[];
  /** Atributos alimentares: true = verificado; ausente = desconhecido. */
  glutenFree?: boolean;
  lactoseFree?: boolean;
  vegan?: boolean;
  organic?: boolean;
  highProtein?: boolean;
  /** Estoque: null/ausente = não controlado; 0 = esgotado. */
  stock?: number | null;
};

export type Category = { slug: string; name: string; emoji: string };

/** Produto pode ser adicionado ao carrinho? */
export const isAvailable = (p: Product) => p.stock == null || p.stock > 0;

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
