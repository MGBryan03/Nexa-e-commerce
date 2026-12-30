import type { Product } from "./products";

/** Complementos por ID do catálogo. IDs inexistentes são ignorados. */
const map: Record<string, string[]> = {
  "8": ["22", "24", "21"], // Pão francês → mussarela, presunto, leite
  "13": ["21", "8", "9"], // Café → leite, pão, bolo
  "21": ["13", "8"],
  "9": ["13", "21"],
  "10": ["11", "12"], // Arroz → feijão, óleo
  "11": ["10", "12"],
  "5": ["7", "16", "14"], // Picanha → linguiça, cerveja, refrigerante
  "7": ["5", "16"],
  "6": ["10", "2"],
  "2": ["3", "12"],
  "3": ["2"],
  "22": ["8", "24"],
  "24": ["8", "22"],
  "18": ["20", "19"],
  "19": ["18", "20"],
  "25": ["26", "28"],
  "28": ["26", "25"],
};

export function getComplements(id: string, find: (id: string) => Product | undefined): Product[] {
  return (map[id] ?? []).map(find).filter((p): p is Product => Boolean(p));
}

/** IDs dos complementos (Fase 37: hidratar por IDs sem catálogo inteiro). */
export const complementIds = (id: string): string[] => map[id] ?? [];
