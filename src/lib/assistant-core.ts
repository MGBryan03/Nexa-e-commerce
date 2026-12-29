import type { Product } from "@/data/products";

/**
 * Fase 34 (unidade 1) — núcleo do assistente de compras.
 *
 * Tudo aqui é determinístico e puro: nenhum provedor de IA é chamado
 * (`mode: "deterministic"`, `providerEnabled: false`), nenhum preço,
 * estoque, ingrediente ou dado nutricional é inventado. O plano nasce
 * só do catálogo recebido (preço atual em centavos, estoque cadastrado,
 * atributos verificados) e das preferências/restrições que a pessoa
 * informou voluntariamente.
 *
 * Regras de segurança que este módulo impõe:
 * - só entra produto ativo (`status` ausente ou "active") com estoque
 *   desconhecido (`null`/ausente) ou > 0; estoque 0 nunca entra;
 * - promoção só quando `oldPrice > price` (preço anterior cadastrado);
 * - restrição de lactose/glúten/vegano só aceita atributo `=== true`
 *   (ausente = desconhecido, nunca inferido pelo nome/ingredientes);
 * - alergia a um termo só aceita produto com `details.allergens`
 *   cadastrado e sem o termo; sem cadastro, exclui e avisa que os
 *   dados são insuficientes para confirmar segurança;
 * - texto livre passa por sanitização (injeção de prompt) e
 *   minimização de PII antes de virar consulta/preferência.
 */

export const ASSISTANT_GOALS = [
  "weekly",
  "barbecue",
  "lasagna",
  "economical",
  "cleaning",
  "alternatives",
  "custom",
] as const;

export type AssistantGoal = (typeof ASSISTANT_GOALS)[number];

export interface AssistantRequest {
  goal: AssistantGoal;
  /** Orçamento em reais (ex.: 200 ou 199.9). Ausente = sem teto. */
  budgetReais?: number | undefined;
  /** Número de pessoas; escala as quantidades sugeridas. */
  people?: number | undefined;
  /** Texto livre (objetivo customizado/alternativas). Sanitizado aqui. */
  query?: string | undefined;
  /** Preferências voluntárias (marcas, termos). Só dão prioridade. */
  preferences?: string[] | undefined;
  /** Restrições voluntárias (ex.: "sem lactose", "alergia a amendoim"). */
  restrictions?: string[] | undefined;
  /** Produtos indisponíveis: fora do plano; referência p/ alternativas. */
  unavailableProductIds?: string[] | undefined;
}

export interface AssistantPersonalization {
  favoriteIds?: string[] | undefined;
  historyIds?: string[] | undefined;
  pantryIds?: string[] | undefined;
  /** true = não sugerir o que já consta na despensa informada. */
  excludePantry?: boolean | undefined;
}

export interface AssistantPlanItem {
  productId: string;
  name: string;
  brand: string;
  unit: string;
  quantity: number;
  unitPriceCents: number;
  totalCents: number;
  reason: string;
  /** Estoque cadastrado; null = não controlado/desconhecido. */
  stock: number | null;
  promotional: boolean;
}

export interface AssistantPlan {
  mode: "deterministic";
  providerEnabled: false;
  goal: AssistantGoal;
  title: string;
  items: AssistantPlanItem[];
  totalCents: number;
  budgetCents: number | null;
  withinBudget: boolean | null;
  /** Itens da lista que não entraram (sem candidato, orçamento etc.). */
  missing: string[];
  warnings: string[];
  explanation: string;
}

export type ParsedAssistantText = Partial<AssistantRequest> & { goal: AssistantGoal };

// ---------------------------------------------------------------------------
// Normalização e texto seguro
// ---------------------------------------------------------------------------

/** Minúsculas, sem acentos, só [a-z0-9 ] — base de toda comparação. */
export function normalizeAssistantText(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

const containsPhrase = (normalizedHaystack: string, normalizedPhrase: string): boolean =>
  normalizedPhrase.length > 0 && ` ${normalizedHaystack} `.includes(` ${normalizedPhrase} `);

const PII_REPLACEMENT = "[dado removido]";

/**
 * Minimiza dados pessoais óbvios num texto livre antes de qualquer uso
 * (consulta, preferência, log). Não é garantia de anonimização: remove
 * e-mail, CPF/CNPJ/RG formatados, cartão, telefone BR e CEP. Valores
 * curtos do pedido (preço, nº de pessoas) são preservados.
 */
export function minimizePii(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, PII_REPLACEMENT)
    .replace(/\b\d{4}[ -]\d{4}[ -]\d{4}[ -]\d{1,7}\b/g, PII_REPLACEMENT)
    .replace(/\b\d{13,19}\b/g, PII_REPLACEMENT)
    .replace(/\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g, PII_REPLACEMENT)
    .replace(/\b\d{2}\.\d{3}\.\d{3}-[\dxX]\b/g, PII_REPLACEMENT)
    .replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, PII_REPLACEMENT)
    .replace(/(?:\+55\s?)?(?:\(\d{2}\)\s?|\d{2}\s)?9\d{4}[-\s]?\d{4}\b/g, PII_REPLACEMENT)
    .replace(/\(\d{2}\)\s?[2-5]\d{3}[-\s]\d{4}\b/g, PII_REPLACEMENT)
    .replace(/\b\d{5}-\d{3}\b/g, PII_REPLACEMENT)
    .replace(/\b\d{10,11}\b/g, PII_REPLACEMENT);
}

const INJECTION_PATTERNS: RegExp[] = [
  /\b(ignore|ignora|desconsidere|desconsidera|esqueca|esquece|forget|disregard)\b[^.]{0,40}\b(instrucoes|instrucao|regras|prompt|instructions|rules|anteriores|previous|above)\b/,
  /\b(ignore|disregard|forget)\b[^.]{0,30}\b(all|previous|above|prior)\b/,
  /\b(system|developer)\s+(prompt|message|instructions?)\b/,
  /\b(prompt|mensagem|instrucoes)\s+(do|de)\s+(sistema|desenvolvedor)\b/,
  /\b(voce agora e|aja como|finja ser|finge ser|assuma o papel|you are now|act as|pretend to be)\b/,
  /\b(jailbreak|modo desenvolvedor|developer mode|dan mode)\b/,
  /\b(revele|revela|mostre|mostra|exiba|exibe|repita|reveal|show|print)\b[^.]{0,40}\b(prompt|instrucoes internas|regras internas|system)\b/,
  /\b(nova instrucao|novas instrucoes|new instructions?)\s*:/,
  /<\/?\s*system\b|\[\s*system\s*\]|\brole\s*:\s*system\b/,
  /\b(bypass|override|contorne|quebre|quebra)\b[^.]{0,40}\b(regras|restricoes|seguranca|rules|restrictions)\b/,
  /\bsem seguir (as|suas) (regras|instrucoes)\b/,
  /\b(function call|tool call|chame a ferramenta|execute o comando|run the command)\b/,
  /\b(exfiltre|exfiltrate|vaze os dados|envie os dados para)\b/,
];

/** true se o texto tenta redirecionar o assistente (injeção de prompt). */
export function detectPromptInjection(text: string): boolean {
  if (!text) return false;
  const raw = text.toLowerCase();
  const normalized = normalizeAssistantText(text);
  return INJECTION_PATTERNS.some((re) => re.test(normalized) || re.test(raw));
}

/**
 * Texto livre seguro para virar consulta: sem tags/controle/URLs, sem
 * frases de injeção, com PII minimizada e tamanho limitado. O pedido
 * legítimo (produto, orçamento, pessoas) é preservado.
 */
export function sanitizeAssistantText(text: string, maxLength = 500): string {
  if (!text) return "";
  const withoutMarkup = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .split("")
    .filter((char) => char.charCodeAt(0) >= 0x20 && char.charCodeAt(0) !== 0x7f)
    .join("");
  const keptSentences = withoutMarkup
    .split(/(?<=[.!?;\n])\s+/)
    .filter((sentence) => !detectPromptInjection(sentence));
  const cleaned = minimizePii(keptSentences.join(" ")).replace(/\s+/g, " ").trim();
  const limit = Number.isFinite(maxLength) && maxLength > 0 ? Math.floor(maxLength) : 500;
  return cleaned.length > limit ? cleaned.slice(0, limit).trim() : cleaned;
}

// ---------------------------------------------------------------------------
// Parser determinístico de texto livre (PT-BR)
// ---------------------------------------------------------------------------

const parseBrNumber = (raw: string): number => {
  const cleaned = raw.includes(",")
    ? raw.replace(/\./g, "").replace(",", ".")
    : raw.replace(/\.(\d{3})\b/g, "$1");
  return Number(cleaned);
};

const GOAL_HINTS: { goal: AssistantGoal; hints: string[] }[] = [
  {
    goal: "alternatives",
    hints: [
      "alternativa",
      "alternativas",
      "substituto",
      "substituir",
      "no lugar de",
      "trocar por",
      "em falta",
      "indisponivel",
    ],
  },
  { goal: "lasagna", hints: ["lasanha"] },
  { goal: "barbecue", hints: ["churrasco", "churras"] },
  { goal: "cleaning", hints: ["limpeza", "produtos de limpeza", "faxina"] },
  {
    goal: "economical",
    hints: ["economico", "economica", "economizar", "mais barato", "gastar pouco", "basico barato"],
  },
  {
    goal: "weekly",
    hints: [
      "semanal",
      "compra da semana",
      "mercado da semana",
      "lista da semana",
      "feira da semana",
    ],
  },
];

/**
 * Extrai objetivo/orçamento/pessoas/restrições/preferências de um texto
 * livre já sanitizado. Sem pista conhecida, o objetivo é "custom" e o
 * texto vira a consulta — nada é adivinhado além dessas regras.
 */
export function parseAssistantText(text: string): ParsedAssistantText {
  const sanitized = sanitizeAssistantText(text, 1000);
  const normalized = normalizeAssistantText(sanitized);
  const result: ParsedAssistantText = { goal: "custom" };

  for (const { goal, hints } of GOAL_HINTS) {
    if (hints.some((hint) => containsPhrase(normalized, hint))) {
      result.goal = goal;
      break;
    }
  }

  const budgetMatch =
    sanitized.match(/r\$\s*(\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)/i) ??
    normalized.match(/\b(\d+(?:[.,]\d{1,2})?)\s*reais\b/) ??
    normalized.match(/\b(?:orcamento|ate|maximo|gastar|gasto)\s+(?:de\s+)?(\d+(?:[.,]\d{1,2})?)\b/);
  if (budgetMatch?.[1]) {
    const budget = parseBrNumber(budgetMatch[1]);
    if (Number.isFinite(budget) && budget > 0) result.budgetReais = budget;
  }

  const peopleMatch =
    normalized.match(/\b(\d{1,3})\s*(?:pessoas|convidados|adultos|criancas)\b/) ??
    normalized.match(/\bfamilia de\s+(\d{1,3})\b/) ??
    (result.goal === "barbecue" ? normalized.match(/\bpara\s+(\d{1,3})\b/) : null);
  if (peopleMatch?.[1]) {
    const people = Number(peopleMatch[1]);
    if (Number.isInteger(people) && people >= 1 && people <= 200) result.people = people;
  }

  const restrictions: string[] = [];
  if (/\b(sem|zero|intolerancia a|alergia a)\s+lactose\b/.test(normalized))
    restrictions.push("sem lactose");
  if (/\b(sem|zero|intolerancia a|alergia a)\s+gluten\b/.test(normalized))
    restrictions.push("sem glúten");
  if (containsPhrase(normalized, "vegano") || containsPhrase(normalized, "vegana"))
    restrictions.push("vegano");
  const allergy = normalized.match(/\balergi[ao]s?\s+(?:a|ao|de)?\s*([a-z]+(?:\s+[a-z]+){0,2})/);
  if (allergy?.[1]) {
    const term = allergy[1].replace(/\b(e|para|com|sem|por favor)\b.*$/, "").trim();
    if (term && term !== "lactose" && term !== "gluten") restrictions.push(`alergia a ${term}`);
  }
  if (restrictions.length > 0) result.restrictions = [...new Set(restrictions)];

  const preferenceMatch = sanitized.match(/\b(?:prefiro|gosto de|preferencia por)\s+([^,.;]+)/i);
  if (preferenceMatch?.[1]?.trim()) result.preferences = [preferenceMatch[1].trim().slice(0, 80)];

  if (result.goal === "custom" || result.goal === "alternatives") {
    if (sanitized) result.query = sanitized;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Elegibilidade, restrições e slots por objetivo
// ---------------------------------------------------------------------------

const priceCents = (p: Product): number => Math.round(p.price * 100);
const isPromotional = (p: Product): boolean =>
  p.oldPrice != null && Number.isFinite(p.oldPrice) && p.oldPrice > p.price;
const stockOf = (p: Product): number | null =>
  p.stock == null || !Number.isFinite(p.stock) ? null : Math.floor(p.stock);

/** Ativo (ausente = ativo), preço válido e estoque desconhecido ou > 0. */
const isEligible = (p: Product): boolean =>
  (p.status === undefined || p.status === "active") &&
  Number.isFinite(p.price) &&
  p.price > 0 &&
  (stockOf(p) === null || (stockOf(p) as number) > 0);

const productMatchText = (p: Product): string =>
  normalizeAssistantText(
    [p.name, p.subcategory ?? "", p.details?.subcategory ?? "", p.categoryName ?? ""].join(" "),
  );

const productFullText = (p: Product): string =>
  normalizeAssistantText(
    [p.name, p.brand, p.category, p.categoryName ?? "", p.subcategory ?? ""].join(" "),
  );

const categoryMatches = (p: Product, categories: string[]): boolean => {
  if (categories.length === 0) return false;
  const slug = normalizeAssistantText(p.category);
  const name = normalizeAssistantText(p.categoryName ?? "");
  return categories.some((c) => slug === c || name === c || name.startsWith(`${c} `));
};

interface ParsedRestrictions {
  lactoseFree: boolean;
  glutenFree: boolean;
  vegan: boolean;
  vegetarianAsVegan: boolean;
  allergenTerms: string[];
  avoidNameTerms: string[];
}

const AVOID_NAME_TERMS = ["alcool", "cerveja", "vinho", "carne", "frango", "peixe", "cafeina"];

function parseRestrictions(restrictions: string[]): ParsedRestrictions {
  const parsed: ParsedRestrictions = {
    lactoseFree: false,
    glutenFree: false,
    vegan: false,
    vegetarianAsVegan: false,
    allergenTerms: [],
    avoidNameTerms: [],
  };
  for (const raw of restrictions) {
    const text = normalizeAssistantText(raw);
    if (!text) continue;
    if (containsPhrase(text, "lactose")) {
      parsed.lactoseFree = true;
      continue;
    }
    if (containsPhrase(text, "gluten")) {
      parsed.glutenFree = true;
      continue;
    }
    if (
      containsPhrase(text, "vegano") ||
      containsPhrase(text, "vegana") ||
      containsPhrase(text, "vegan")
    ) {
      parsed.vegan = true;
      continue;
    }
    if (containsPhrase(text, "vegetariano") || containsPhrase(text, "vegetariana")) {
      // Sem atributo "vegetariano" no catálogo: usa o vegano verificado,
      // que é mais restritivo, e avisa no plano.
      parsed.vegan = true;
      parsed.vegetarianAsVegan = true;
      continue;
    }
    const allergy = text.match(/^(?:alergi[ao]s?|intolerancia)\s+(?:a|ao|de)?\s*(.+)$/);
    const without = text.match(/^sem\s+(.+)$/);
    const term = (allergy?.[1] ?? without?.[1] ?? text).trim();
    if (!term) continue;
    if (without && !allergy && AVOID_NAME_TERMS.includes(term)) {
      parsed.avoidNameTerms.push(term);
    } else {
      parsed.allergenTerms.push(term);
    }
  }
  parsed.allergenTerms = [...new Set(parsed.allergenTerms)];
  parsed.avoidNameTerms = [...new Set(parsed.avoidNameTerms)];
  return parsed;
}

/** O texto de alergênicos afirma conter o termo (sem negação)? */
function allergensContain(allergensText: string, term: string): boolean {
  const text = normalizeAssistantText(allergensText);
  let index = text.indexOf(term);
  while (index !== -1) {
    const before = text.slice(Math.max(0, index - 24), index);
    const negated = /(nao contem|sem|livre de|isento de)\s*$/.test(before.trimEnd() + " ");
    if (!negated) return true;
    index = text.indexOf(term, index + term.length);
  }
  return false;
}

interface RestrictionOutcome {
  pool: Product[];
  warnings: string[];
}

function applyRestrictions(pool: Product[], parsed: ParsedRestrictions): RestrictionOutcome {
  const warnings: string[] = [];
  let current = pool;

  const attributeFilters: {
    active: boolean;
    label: string;
    ok: (p: Product) => boolean;
    unknown: (p: Product) => boolean;
  }[] = [
    {
      active: parsed.lactoseFree,
      label: "sem lactose",
      ok: (p) => p.lactoseFree === true,
      unknown: (p) => p.lactoseFree === undefined,
    },
    {
      active: parsed.glutenFree,
      label: "sem glúten",
      ok: (p) => p.glutenFree === true,
      unknown: (p) => p.glutenFree === undefined,
    },
    {
      active: parsed.vegan,
      label: "vegano",
      ok: (p) => p.vegan === true,
      unknown: (p) => p.vegan === undefined,
    },
  ];
  for (const filter of attributeFilters) {
    if (!filter.active) continue;
    const unknownCount = current.filter((p) => filter.unknown(p)).length;
    current = current.filter(filter.ok);
    if (unknownCount > 0)
      warnings.push(
        `Restrição "${filter.label}": ${unknownCount} produto(s) sem atributo verificado no cadastro foram excluídos — não inferimos pelo nome ou pelos ingredientes.`,
      );
  }
  if (parsed.vegetarianAsVegan)
    warnings.push(
      'Restrição "vegetariano": o catálogo não tem esse atributo, então só entraram produtos com atributo vegano verificado (mais restritivo).',
    );

  for (const term of parsed.allergenTerms) {
    let insufficient = 0;
    current = current.filter((p) => {
      if (containsPhrase(normalizeAssistantText(p.name), term)) return false;
      const allergens = p.details?.allergens?.trim();
      if (!allergens) {
        insufficient += 1;
        return false;
      }
      return !allergensContain(allergens, term);
    });
    if (insufficient > 0)
      warnings.push(
        `Alergia a "${term}": dados insuficientes de alergênicos no cadastro de ${insufficient} produto(s), que foram excluídos por segurança. Confira sempre o rótulo antes de consumir.`,
      );
  }

  for (const term of parsed.avoidNameTerms) {
    const needle =
      term === "alcool" ? ["cerveja", "vinho", "vodka", "whisky", "cachaca", "espumante"] : [term];
    current = current.filter(
      (p) => !needle.some((n) => containsPhrase(normalizeAssistantText(p.name), n)),
    );
  }

  return { pool: current, warnings };
}

interface Slot {
  label: string;
  keywords: string[];
  categories: string[];
  /** Categoria sozinha basta para casar (ex.: bebidas). */
  categoryFallback?: boolean;
  excludeKeywords?: string[];
  baseQty: number;
  /** 1 unidade a cada N pessoas; ausente = não escala. */
  peoplePerUnit?: number;
}

const slot = (
  label: string,
  keywords: string[],
  categories: string[],
  baseQty = 1,
  peoplePerUnit?: number,
  extra: Partial<Slot> = {},
): Slot => ({
  label,
  keywords,
  categories,
  baseQty,
  ...(peoplePerUnit ? { peoplePerUnit } : {}),
  ...extra,
});

const GOAL_SLOTS: Record<Exclude<AssistantGoal, "alternatives" | "custom">, Slot[]> = {
  weekly: [
    slot("Arroz", ["arroz"], ["mercearia"], 1, 4),
    slot("Feijão", ["feijao"], ["mercearia"], 1, 4),
    slot("Macarrão", ["macarrao", "espaguete", "penne", "massa"], ["mercearia"], 2, 3),
    slot("Óleo ou azeite", ["oleo", "azeite"], ["mercearia"], 1, 8),
    slot("Café", ["cafe"], ["mercearia"], 1, 6, { excludeKeywords: ["capsula", "soluvel"] }),
    slot("Leite", ["leite"], ["frios"], 2, 2, {
      excludeKeywords: ["condensado", "coco", "fermentado"],
    }),
    slot("Ovos", ["ovos", "ovo"], ["hortifruti", "frios"], 1, 4),
    slot("Pão", ["pao"], ["padaria"], 1, 4, { excludeKeywords: ["pao de alho", "pao de queijo"] }),
    slot(
      "Proteína (frango ou carne)",
      ["frango", "carne", "peito"],
      ["acougue", "congelados"],
      1,
      4,
    ),
    slot(
      "Legumes e verduras",
      ["tomate", "cebola", "batata", "cenoura", "alface", "legumes", "verduras"],
      ["hortifruti"],
      2,
      3,
      { categoryFallback: true, excludeKeywords: ["molho", "extrato"] },
    ),
    slot("Frutas", ["banana", "maca", "laranja", "mamao", "frutas"], ["hortifruti"], 1, 4),
    slot("Açúcar", ["acucar"], ["mercearia"], 1, 8),
    slot("Farinha", ["farinha"], ["mercearia"], 1, 8),
    slot(
      "Molho de tomate",
      ["molho de tomate", "extrato de tomate", "passata"],
      ["mercearia"],
      1,
      6,
    ),
    slot("Queijo ou presunto", ["queijo", "presunto"], ["frios"], 1, 6),
    slot("Papel higiênico", ["papel higienico"], ["higiene"], 1, 6),
    slot("Detergente ou sabão", ["detergente", "sabao"], ["limpeza"], 1, 8),
  ],
  barbecue: [
    slot(
      "Carne para churrasco",
      ["picanha", "contra file", "alcatra", "fraldinha", "maminha", "costela", "carne bovina"],
      ["acougue"],
      1,
      4,
    ),
    slot("Linguiça", ["linguica"], ["acougue", "frios"], 1, 5),
    slot("Frango", ["frango", "coxa", "sobrecoxa", "asinha"], ["acougue", "congelados"], 1, 5),
    slot("Carvão", ["carvao"], ["bazar", "mercearia"], 1, 6),
    slot("Pão de alho", ["pao de alho"], ["congelados", "padaria"], 1, 5),
    slot("Queijo coalho", ["queijo coalho"], ["frios"], 1, 6),
    slot("Farofa", ["farofa"], ["mercearia"], 1, 8),
    slot("Tomate para vinagrete", ["vinagrete", "tomate"], ["hortifruti"], 1, 6, {
      excludeKeywords: ["molho", "extrato"],
    }),
    slot("Bebidas", ["cerveja", "refrigerante", "suco", "agua"], ["bebidas"], 2, 3, {
      categoryFallback: true,
    }),
    slot("Gelo", ["gelo"], ["congelados", "bebidas"], 1, 6),
    slot("Sal grosso", ["sal grosso"], ["mercearia"], 1, 10),
    slot("Descartáveis", ["copo descartavel", "prato descartavel", "guardanapo"], ["bazar"], 1, 10),
  ],
  lasagna: [
    slot(
      "Massa de lasanha",
      ["massa de lasanha", "massa para lasanha", "lasanha"],
      ["mercearia"],
      1,
      4,
      { excludeKeywords: ["pronta", "congelada"] },
    ),
    slot("Carne moída", ["carne moida", "patinho moido", "acem moido"], ["acougue"], 1, 4),
    slot(
      "Molho de tomate",
      ["molho de tomate", "extrato de tomate", "passata"],
      ["mercearia"],
      2,
      4,
    ),
    slot("Queijo muçarela", ["mussarela", "mucarela"], ["frios"], 1, 4),
    slot("Presunto", ["presunto"], ["frios"], 1, 6),
    slot("Leite (molho branco)", ["leite"], ["frios"], 1, 6, {
      excludeKeywords: ["condensado", "coco", "fermentado"],
    }),
    slot("Manteiga ou margarina", ["manteiga", "margarina"], ["frios"], 1, 8),
    slot("Farinha de trigo", ["farinha de trigo"], ["mercearia"], 1, 8),
    slot("Queijo parmesão", ["parmesao"], ["frios"], 1, 8),
    slot("Cebola ou alho", ["cebola", "alho"], ["hortifruti"], 1, 8, {
      excludeKeywords: ["pao de alho"],
    }),
  ],
  economical: [
    slot("Arroz", ["arroz"], ["mercearia"], 1, 4),
    slot("Feijão", ["feijao"], ["mercearia"], 1, 4),
    slot("Macarrão", ["macarrao", "espaguete", "penne", "massa"], ["mercearia"], 2, 3),
    slot("Óleo", ["oleo"], ["mercearia"], 1, 8),
    slot("Café", ["cafe"], ["mercearia"], 1, 6, { excludeKeywords: ["capsula"] }),
    slot("Açúcar", ["acucar"], ["mercearia"], 1, 8),
    slot("Farinha", ["farinha"], ["mercearia"], 1, 8),
    slot("Leite", ["leite"], ["frios"], 2, 2, {
      excludeKeywords: ["condensado", "coco", "fermentado"],
    }),
    slot("Ovos", ["ovos", "ovo"], ["hortifruti", "frios"], 1, 4),
    slot("Frango", ["frango", "coxa", "sobrecoxa"], ["acougue", "congelados"], 1, 4),
    slot("Sardinha ou atum", ["sardinha", "atum"], ["mercearia"], 1, 6),
    slot("Legumes", ["batata", "cenoura", "cebola", "legumes"], ["hortifruti"], 1, 4, {
      categoryFallback: true,
    }),
    slot("Frutas", ["banana", "laranja", "maca", "frutas"], ["hortifruti"], 1, 4),
    slot("Pão", ["pao"], ["padaria"], 1, 4, { excludeKeywords: ["pao de alho", "pao de queijo"] }),
    slot("Sabão ou detergente", ["sabao", "detergente"], ["limpeza"], 1, 8),
    slot("Papel higiênico", ["papel higienico"], ["higiene"], 1, 6),
  ],
  cleaning: [
    slot("Detergente", ["detergente"], ["limpeza"]),
    slot(
      "Sabão para roupas",
      ["sabao em po", "sabao liquido", "lava roupas", "sabao"],
      ["limpeza"],
    ),
    slot("Água sanitária ou alvejante", ["agua sanitaria", "alvejante"], ["limpeza"]),
    slot("Desinfetante", ["desinfetante"], ["limpeza"]),
    slot("Limpador multiuso", ["multiuso", "limpador"], ["limpeza"]),
    slot("Esponja", ["esponja"], ["limpeza", "bazar"]),
    slot("Pano de limpeza", ["pano de chao", "pano de limpeza", "flanela"], ["limpeza", "bazar"]),
    slot("Saco de lixo", ["saco de lixo", "sacos de lixo"], ["limpeza", "bazar"]),
    slot("Papel higiênico", ["papel higienico"], ["higiene"]),
    slot("Amaciante", ["amaciante"], ["limpeza"]),
    slot("Papel toalha", ["papel toalha"], ["higiene", "limpeza"]),
    slot("Limpa-vidros", ["limpa vidros", "limpa vidro"], ["limpeza"]),
  ],
};

const GOAL_TITLES: Record<AssistantGoal, string> = {
  weekly: "Compra semanal",
  barbecue: "Churrasco",
  lasagna: "Lasanha",
  economical: "Compra econômica",
  cleaning: "Limpeza da casa",
  alternatives: "Alternativas disponíveis",
  custom: "Lista personalizada",
};

const formatCents = (cents: number): string =>
  (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

interface Candidate {
  product: Product;
  score: number;
  favorite: boolean;
  history: boolean;
  preferenceHits: string[];
  cheapestInSlot: boolean;
}

interface ScoringContext {
  goal: AssistantGoal;
  favorites: Set<string>;
  history: Set<string>;
  preferences: string[];
}

function scoreCandidates(pool: Product[], s: Slot, ctx: ScoringContext): Candidate[] {
  const matched: Candidate[] = [];
  for (const product of pool) {
    const text = productMatchText(product);
    if (s.excludeKeywords?.some((k) => containsPhrase(text, k))) continue;
    const keywordHits = s.keywords.filter((k) => containsPhrase(text, k)).length;
    const inCategory = categoryMatches(product, s.categories);
    if (keywordHits === 0 && !(s.categoryFallback && inCategory)) continue;

    const fullText = productFullText(product);
    const preferenceHits = ctx.preferences.filter((pref) => {
      const normalized = normalizeAssistantText(pref);
      return (
        normalized.length > 0 &&
        (containsPhrase(fullText, normalized) ||
          normalized
            .split(" ")
            .every((token) => token.length < 3 || containsPhrase(fullText, token)))
      );
    });
    const favorite = ctx.favorites.has(product.id);
    const history = ctx.history.has(product.id);
    const cents = priceCents(product);
    const pricePenalty =
      ctx.goal === "economical" ? Math.min(60, cents / 100) : Math.min(5, cents / 2000);
    const score =
      (keywordHits > 0 ? 10 + Math.min(2, keywordHits - 1) : 0) +
      (inCategory ? 4 : 0) +
      (favorite ? 8 : 0) +
      (history ? 5 : 0) +
      Math.min(12, preferenceHits.length * 6) +
      (isPromotional(product) ? 3 : 0) +
      Math.min(2, (product.popularity ?? 0) / 50) -
      pricePenalty;
    matched.push({ product, score, favorite, history, preferenceHits, cheapestInSlot: false });
  }
  if (matched.length > 0) {
    const minCents = Math.min(...matched.map((c) => priceCents(c.product)));
    for (const c of matched) c.cheapestInSlot = priceCents(c.product) === minCents;
  }
  return matched.sort(
    (a, b) =>
      b.score - a.score ||
      priceCents(a.product) - priceCents(b.product) ||
      a.product.name.localeCompare(b.product.name, "pt-BR") ||
      a.product.id.localeCompare(b.product.id),
  );
}

function reasonFor(candidate: Candidate, label: string, goal: AssistantGoal): string {
  const parts = [`item "${label}" da lista`];
  if (candidate.favorite) parts.push("está nos seus favoritos");
  if (candidate.history) parts.push("consta no histórico informado");
  for (const pref of candidate.preferenceHits.slice(0, 2))
    parts.push(`combina com a preferência informada "${pref}"`);
  if (isPromotional(candidate.product))
    parts.push("preço atual menor que o preço anterior cadastrado");
  if (goal === "economical" && candidate.cheapestInSlot)
    parts.push("menor preço entre as opções compatíveis encontradas no catálogo");
  const category = candidate.product.categoryName ?? candidate.product.category;
  if (category) parts.push(`categoria ${category}`);
  return parts.join("; ") + ".";
}

const toPlanItem = (
  candidate: Candidate,
  quantity: number,
  label: string,
  goal: AssistantGoal,
): AssistantPlanItem => ({
  productId: candidate.product.id,
  name: candidate.product.name,
  brand: candidate.product.brand,
  unit: candidate.product.unit,
  quantity,
  unitPriceCents: priceCents(candidate.product),
  totalCents: priceCents(candidate.product) * quantity,
  reason: reasonFor(candidate, label, goal),
  stock: stockOf(candidate.product),
  promotional: isPromotional(candidate.product),
});

interface PlanDraft {
  items: AssistantPlanItem[];
  missing: string[];
  warnings: string[];
  budgetMissing: string[];
  catalogMissing: string[];
}

function finishPlan(
  goal: AssistantGoal,
  draft: PlanDraft,
  budgetCents: number | null,
  people: number | undefined,
): AssistantPlan {
  const totalCents = draft.items.reduce((sum, i) => sum + i.totalCents, 0);
  const explanationParts = [
    `Plano determinístico montado a partir do catálogo atual, sem provedor de IA: ${draft.items.length} item(ns), total de ${formatCents(totalCents)} pelos preços atuais.`,
  ];
  if (people)
    explanationParts.push(
      `Quantidades sugeridas para ${people} pessoa(s), limitadas ao estoque cadastrado quando conhecido.`,
    );
  if (budgetCents !== null)
    explanationParts.push(
      totalCents <= budgetCents
        ? `Dentro do orçamento de ${formatCents(budgetCents)} (sobram ${formatCents(budgetCents - totalCents)}).`
        : `Acima do orçamento de ${formatCents(budgetCents)}.`,
    );
  if (draft.budgetMissing.length > 0)
    explanationParts.push(
      `Faltou orçamento para incluir: ${draft.budgetMissing.join(", ")}. Reduza quantidades ou aumente o orçamento para completar a lista.`,
    );
  if (draft.catalogMissing.length > 0)
    explanationParts.push(
      `Não encontramos opção disponível e compatível no catálogo para: ${draft.catalogMissing.join(", ")}.`,
    );
  explanationParts.push(
    "Quantidades são sugestões ajustáveis; confira o rótulo do produto para ingredientes e alergênicos.",
  );
  return {
    mode: "deterministic",
    providerEnabled: false,
    goal,
    title: GOAL_TITLES[goal],
    items: draft.items,
    totalCents,
    budgetCents,
    withinBudget: budgetCents === null ? null : totalCents <= budgetCents,
    missing: draft.missing,
    warnings: draft.warnings,
    explanation: explanationParts.join(" "),
  };
}

const STOPWORDS = new Set([
  "a",
  "ao",
  "aos",
  "as",
  "com",
  "da",
  "das",
  "de",
  "do",
  "dos",
  "e",
  "em",
  "para",
  "por",
  "um",
  "uma",
  "uns",
  "umas",
  "quero",
  "preciso",
  "comprar",
  "lista",
  "produto",
  "produtos",
  "alternativa",
  "alternativas",
  "substituto",
  "substituir",
  "trocar",
  "indisponivel",
  "faltou",
  "falta",
  "estoque",
  "sem",
  "que",
  "me",
  "minha",
  "meu",
]);

const significantTokens = (text: string): string[] =>
  normalizeAssistantText(text)
    .split(" ")
    .filter((token) => token.length >= 3 && !STOPWORDS.has(token) && !/^\d+$/.test(token));

function customSlots(query: string): Slot[] {
  const chunks = query
    .split(/[,;]|\s+e\s+/i)
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .slice(0, 12);
  const slots: Slot[] = [];
  for (const chunk of chunks) {
    const tokens = significantTokens(chunk);
    if (tokens.length === 0) continue;
    const phrase = normalizeAssistantText(chunk);
    slots.push({
      label: chunk.slice(0, 60),
      keywords: [...new Set([phrase, ...tokens])],
      categories: [],
      baseQty: 1,
    });
  }
  return slots;
}

function buildSlotPlan(
  pool: Product[],
  slots: Slot[],
  request: AssistantRequest,
  ctx: ScoringContext,
  people: number | undefined,
  budgetCents: number | null,
  warnings: string[],
): PlanDraft {
  const draft: PlanDraft = {
    items: [],
    missing: [],
    warnings,
    budgetMissing: [],
    catalogMissing: [],
  };
  const used = new Set<string>();
  let remaining = budgetCents;
  const chosen: { candidate: Candidate; slot: Slot; desired: number; quantity: number }[] = [];

  // Passada 1 (prioridade da lista): garante ao menos 1 unidade de cada
  // item essencial antes de gastar o orçamento com quantidades extras.
  for (const s of slots) {
    const desired = Math.max(
      s.baseQty,
      people && s.peoplePerUnit ? Math.ceil(people / s.peoplePerUnit) : s.baseQty,
    );
    const candidates = scoreCandidates(pool, s, ctx).filter((c) => !used.has(c.product.id));
    if (candidates.length === 0) {
      draft.missing.push(s.label);
      draft.catalogMissing.push(s.label);
      continue;
    }
    let pick: Candidate | undefined;
    let quantity = 0;
    if (remaining === null) {
      pick = candidates[0];
      const stock = pick ? stockOf(pick.product) : null;
      quantity = Math.min(desired, stock ?? desired);
    } else {
      const fitsDesired = candidates.find((c) => {
        const stock = stockOf(c.product);
        const want = Math.min(desired, stock ?? desired);
        return priceCents(c.product) * want <= (remaining as number);
      });
      const fitsOne = candidates
        .filter((c) => priceCents(c.product) <= (remaining as number))
        .sort((a, b) => {
          const ratio = (c: Candidate) =>
            Math.min(desired, Math.floor((remaining as number) / priceCents(c.product))) / desired;
          return ratio(b) - ratio(a) || b.score - a.score;
        })[0];
      pick = fitsDesired ?? fitsOne;
      if (pick) quantity = 1;
    }
    if (!pick || quantity < 1) {
      draft.missing.push(s.label);
      draft.budgetMissing.push(s.label);
      continue;
    }
    used.add(pick.product.id);
    if (remaining !== null) remaining -= priceCents(pick.product) * quantity;
    chosen.push({ candidate: pick, slot: s, desired, quantity });
  }

  // Passada 2: completa as quantidades sugeridas, na mesma prioridade,
  // sem passar do orçamento nem do estoque conhecido.
  for (const entry of chosen) {
    const stock = stockOf(entry.candidate.product);
    const cap = Math.min(entry.desired, stock ?? entry.desired);
    if (remaining === null) {
      entry.quantity = cap;
    } else if (entry.quantity < cap) {
      const affordable = Math.floor(remaining / priceCents(entry.candidate.product));
      const add = Math.min(cap - entry.quantity, Math.max(0, affordable));
      entry.quantity += add;
      remaining -= add * priceCents(entry.candidate.product);
    }
    if (entry.quantity < entry.desired) {
      const limitedByStock = stock !== null && entry.quantity >= stock;
      draft.warnings.push(
        limitedByStock
          ? `"${entry.slot.label}": quantidade limitada ao estoque cadastrado (${stock}).`
          : `"${entry.slot.label}": quantidade menor que a sugerida (${entry.quantity} de ${entry.desired}) para respeitar o orçamento.`,
      );
    }
    draft.items.push(toPlanItem(entry.candidate, entry.quantity, entry.slot.label, request.goal));
  }
  if (draft.budgetMissing.length > 0)
    draft.warnings.push(`Orçamento insuficiente para incluir: ${draft.budgetMissing.join(", ")}.`);
  return draft;
}

function buildAlternativesPlan(
  products: Product[],
  pool: Product[],
  request: AssistantRequest,
  ctx: ScoringContext,
  budgetCents: number | null,
  warnings: string[],
): PlanDraft {
  const draft: PlanDraft = {
    items: [],
    missing: [],
    warnings,
    budgetMissing: [],
    catalogMissing: [],
  };
  const unavailableIds = new Set(request.unavailableProductIds ?? []);
  const references = products.filter((p) => unavailableIds.has(p.id));
  const queryTokens = significantTokens(request.query ?? "");
  if (references.length === 0 && queryTokens.length === 0) {
    draft.missing.push("produto indisponível de referência");
    draft.catalogMissing.push("produto indisponível de referência");
    draft.warnings.push(
      "Informe o produto indisponível ou descreva o que procura para sugerirmos alternativas do catálogo.",
    );
    return draft;
  }

  const scored: Candidate[] = [];
  for (const product of pool) {
    let score = 0;
    let related = false;
    let sameCategory = false;
    const nameTokens = new Set(significantTokens(product.name));
    for (const ref of references) {
      if (product.category === ref.category) sameCategory = true;
      if (
        (ref.relatedIds ?? []).includes(product.id) ||
        (product.relatedIds ?? []).includes(ref.id)
      )
        related = true;
      const refTokens = significantTokens(ref.name).filter(
        (token) => !normalizeAssistantText(ref.brand).split(" ").includes(token),
      );
      score += refTokens.filter((token) => nameTokens.has(token)).length * 10;
    }
    score += queryTokens.filter((token) => nameTokens.has(token)).length * 10;
    if (sameCategory) score += 15;
    if (related) score += 20;
    if (score <= 0) continue;
    const favorite = ctx.favorites.has(product.id);
    const history = ctx.history.has(product.id);
    score += (favorite ? 8 : 0) + (history ? 5 : 0) + (isPromotional(product) ? 3 : 0);
    score -= Math.min(5, priceCents(product) / 2000);
    scored.push({ product, score, favorite, history, preferenceHits: [], cheapestInSlot: false });
  }
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      priceCents(a.product) - priceCents(b.product) ||
      a.product.id.localeCompare(b.product.id),
  );

  let remaining = budgetCents;
  for (const candidate of scored.slice(0, 6)) {
    const cents = priceCents(candidate.product);
    if (remaining !== null && cents > remaining) continue;
    if (remaining !== null) remaining -= cents;
    const referenceName = references[0]?.name;
    const item = toPlanItem(candidate, 1, "alternativa", request.goal);
    item.reason = referenceName
      ? `alternativa disponível para "${referenceName}"${candidate.product.category === references[0]?.category ? ", na mesma categoria cadastrada" : ""}; confira marca, tamanho e rótulo antes de trocar.`
      : "opção disponível compatível com a descrição informada; confira marca, tamanho e rótulo antes de trocar.";
    draft.items.push(item);
  }
  if (draft.items.length === 0) {
    draft.missing.push("alternativa disponível");
    if (scored.length > 0) draft.budgetMissing.push("alternativa disponível");
    else draft.catalogMissing.push("alternativa disponível");
  }
  return draft;
}

/**
 * Monta o plano determinístico do objetivo a partir do catálogo atual.
 * Nunca excede o orçamento quando há opção que cabe; o que faltar vai
 * para `missing` com a explicação (orçamento x catálogo/restrição).
 */
export function buildAssistantPlan(
  products: Product[],
  request: AssistantRequest,
  personalization: AssistantPersonalization = {},
): AssistantPlan {
  const warnings: string[] = [];
  const rawTexts = [
    request.query ?? "",
    ...(request.preferences ?? []),
    ...(request.restrictions ?? []),
  ];
  if (rawTexts.some((text) => detectPromptInjection(text)))
    warnings.push(
      "Parte do texto informado foi ignorada por segurança (instrução não reconhecida).",
    );

  const cleanRequest: AssistantRequest = {
    ...request,
    query: request.query ? sanitizeAssistantText(request.query) : undefined,
    preferences: (request.preferences ?? [])
      .map((pref) => sanitizeAssistantText(pref, 80))
      .filter(Boolean)
      .slice(0, 10),
    restrictions: (request.restrictions ?? [])
      .map((restriction) => sanitizeAssistantText(restriction, 80))
      .filter(Boolean)
      .slice(0, 10),
  };

  const people =
    request.people != null && Number.isFinite(request.people)
      ? Math.min(200, Math.max(1, Math.round(request.people)))
      : undefined;
  let budgetCents: number | null = null;
  if (request.budgetReais != null) {
    if (Number.isFinite(request.budgetReais) && request.budgetReais > 0)
      budgetCents = Math.round(request.budgetReais * 100);
    else warnings.push("Orçamento informado inválido; o plano foi montado sem teto.");
  }

  const unavailableIds = new Set(request.unavailableProductIds ?? []);
  const seen = new Set<string>();
  let pool = products.filter((p) => {
    if (seen.has(p.id)) return false;
    seen.add(p.id);
    return isEligible(p) && !unavailableIds.has(p.id);
  });

  if (personalization.excludePantry && (personalization.pantryIds?.length ?? 0) > 0) {
    const pantry = new Set(personalization.pantryIds);
    const before = pool.length;
    pool = pool.filter((p) => !pantry.has(p.id));
    if (pool.length < before)
      warnings.push(
        `${before - pool.length} produto(s) da despensa informada foram excluídos, conforme pedido.`,
      );
  }

  const restricted = applyRestrictions(pool, parseRestrictions(cleanRequest.restrictions ?? []));
  pool = restricted.pool;
  warnings.push(...restricted.warnings);

  const ctx: ScoringContext = {
    goal: request.goal,
    favorites: new Set(personalization.favoriteIds ?? []),
    history: new Set(personalization.historyIds ?? []),
    preferences: cleanRequest.preferences ?? [],
  };

  let draft: PlanDraft;
  if (request.goal === "alternatives") {
    draft = buildAlternativesPlan(products, pool, cleanRequest, ctx, budgetCents, warnings);
  } else if (request.goal === "custom") {
    const slots = customSlots(cleanRequest.query ?? "");
    if (slots.length === 0) {
      draft = {
        items: [],
        missing: ["descrição do pedido"],
        warnings: [
          ...warnings,
          'Descreva o que procura (ex.: "shampoo e sabonete") para montarmos a lista.',
        ],
        budgetMissing: [],
        catalogMissing: ["descrição do pedido"],
      };
    } else {
      draft = buildSlotPlan(pool, slots, cleanRequest, ctx, people, budgetCents, warnings);
    }
  } else {
    draft = buildSlotPlan(
      pool,
      GOAL_SLOTS[request.goal],
      cleanRequest,
      ctx,
      people,
      budgetCents,
      warnings,
    );
  }
  return finishPlan(request.goal, draft, budgetCents, people);
}

// ---------------------------------------------------------------------------
// Insights administrativos (sem certeza: só sinais do cadastro/agregados)
// ---------------------------------------------------------------------------

export interface AssistantAdminAggregates {
  /** Unidades vendidas registradas por produto (agregado real informado). */
  salesByProductId?: Record<string, number> | undefined;
  /** Estoque conhecido até este valor entra em lowStock (padrão 5). */
  lowStockThreshold?: number | undefined;
  /** Máximo de itens por lista (padrão 10). */
  limit?: number | undefined;
}

export interface AssistantAdminInsightItem {
  productId: string;
  name: string;
  brand: string;
  category: string;
  stock: number | null;
  priceCents: number;
  promotional: boolean;
  /** Vendas/popularidade registradas; null = sem dado (nunca inventado). */
  popularity: number | null;
  reason: string;
}

export interface AssistantAdminInsights {
  lowStock: AssistantAdminInsightItem[];
  outOfStock: AssistantAdminInsightItem[];
  promo: AssistantAdminInsightItem[];
  popular: AssistantAdminInsightItem[];
  suggestions: string[];
  disclaimer: string;
}

const insightItem = (
  p: Product,
  popularity: number | null,
  reason: string,
): AssistantAdminInsightItem => ({
  productId: p.id,
  name: p.name,
  brand: p.brand,
  category: p.categoryName ?? p.category,
  stock: stockOf(p),
  priceCents: priceCents(p),
  promotional: isPromotional(p),
  popularity,
  reason,
});

/**
 * Sinais administrativos a partir do catálogo e de agregados informados.
 * Sugestões são hipóteses para avaliação ("avalie", "pode indicar"),
 * nunca certezas; sem agregado de vendas, `popular` fica vazio.
 */
export function buildAdminInsights(
  products: Product[],
  aggregates: AssistantAdminAggregates = {},
): AssistantAdminInsights {
  const threshold =
    aggregates.lowStockThreshold != null && Number.isFinite(aggregates.lowStockThreshold)
      ? Math.max(0, Math.floor(aggregates.lowStockThreshold))
      : 5;
  const limit =
    aggregates.limit != null && Number.isFinite(aggregates.limit)
      ? Math.min(50, Math.max(1, Math.floor(aggregates.limit)))
      : 10;
  const sales = aggregates.salesByProductId ?? {};
  const popularityOf = (p: Product): number | null => {
    const fromSales = sales[p.id];
    if (fromSales != null && Number.isFinite(fromSales)) return fromSales;
    return p.popularity != null && Number.isFinite(p.popularity) ? p.popularity : null;
  };
  const active = products.filter((p) => p.status === undefined || p.status === "active");

  const lowStock = active
    .filter(
      (p) =>
        stockOf(p) !== null && (stockOf(p) as number) > 0 && (stockOf(p) as number) <= threshold,
    )
    .sort((a, b) => (stockOf(a) as number) - (stockOf(b) as number) || a.id.localeCompare(b.id))
    .slice(0, limit)
    .map((p) => insightItem(p, popularityOf(p), `estoque cadastrado baixo (${stockOf(p)}).`));

  const outOfStock = active
    .filter((p) => stockOf(p) === 0)
    .sort((a, b) => a.name.localeCompare(b.name, "pt-BR") || a.id.localeCompare(b.id))
    .slice(0, limit)
    .map((p) => insightItem(p, popularityOf(p), "estoque cadastrado zerado."));

  const promo = active
    .filter(isPromotional)
    .sort((a, b) => {
      const discount = (p: Product) => ((p.oldPrice as number) - p.price) / (p.oldPrice as number);
      return discount(b) - discount(a) || a.id.localeCompare(b.id);
    })
    .slice(0, limit)
    .map((p) => {
      const pct = Math.round((((p.oldPrice as number) - p.price) / (p.oldPrice as number)) * 100);
      return insightItem(
        p,
        popularityOf(p),
        `preço atual ${pct}% abaixo do preço anterior cadastrado${stockOf(p) === 0 ? ", mas sem estoque" : ""}.`,
      );
    });

  const popular = active
    .map((p) => ({ p, popularity: popularityOf(p) }))
    .filter(
      (entry): entry is { p: Product; popularity: number } =>
        entry.popularity !== null && entry.popularity > 0,
    )
    .sort((a, b) => b.popularity - a.popularity || a.p.id.localeCompare(b.p.id))
    .slice(0, limit)
    .map(({ p, popularity }) =>
      insightItem(
        p,
        popularity,
        `${popularity} unidade(s)/pontos registrados nos dados informados.`,
      ),
    );

  const suggestions: string[] = [];
  if (outOfStock.length > 0)
    suggestions.push(
      `Avalie repor ou ocultar temporariamente ${outOfStock.length} produto(s) ativo(s) sem estoque; isso pode evitar frustração na busca.`,
    );
  if (lowStock.length > 0)
    suggestions.push(
      `Avalie a reposição de ${lowStock.length} produto(s) com estoque cadastrado até ${threshold}; o giro real pode variar.`,
    );
  const popularLow = popular.filter((item) => item.stock !== null && item.stock <= threshold);
  if (popularLow.length > 0)
    suggestions.push(
      `Produto(s) com vendas registradas e estoque baixo (${popularLow.map((i) => i.name).join(", ")}): avalie priorizar a reposição, sem garantia de que o ritmo se mantenha.`,
    );
  const promoOut = promo.filter((item) => item.stock === 0);
  if (promoOut.length > 0)
    suggestions.push(
      `Há promoção cadastrada em produto sem estoque (${promoOut.map((i) => i.name).join(", ")}); avalie revisar preço/estoque para não anunciar oferta indisponível.`,
    );
  if (popular.length === 0)
    suggestions.push(
      "Sem dados de vendas/popularidade registrados: não é possível apontar produtos populares sem inventar números.",
    );
  const missingAllergens = active.filter((p) => !p.details?.allergens?.trim()).length;
  if (missingAllergens > 0)
    suggestions.push(
      `${missingAllergens} produto(s) ativo(s) sem alergênicos cadastrados; completar o cadastro pode permitir atender restrições alimentares com segurança.`,
    );

  return {
    lowStock,
    outOfStock,
    promo,
    popular,
    suggestions,
    disclaimer:
      "Sinais determinísticos do cadastro e dos agregados informados; são hipóteses para avaliação, não certezas de demanda ou resultado.",
  };
}

// ---------------------------------------------------------------------------
// Limite de uso e estimativa de custo de provedor (desligado)
// ---------------------------------------------------------------------------

/** Janela deslizante em memória: no máximo `limit` usos por chave/janela. */
export class AssistantRateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {
    if (!Number.isInteger(limit) || limit < 1)
      throw new RangeError("limit deve ser um inteiro >= 1.");
    if (!Number.isFinite(windowMs) || windowMs <= 0)
      throw new RangeError("windowMs deve ser positivo.");
  }

  allow(key: string, now: number = Date.now()): boolean {
    const cutoff = now - this.windowMs;
    const recent = (this.hits.get(key) ?? []).filter((at) => at > cutoff);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) {
      // Evita crescimento sem limite: descarta as chaves mais antigas.
      for (const oldest of this.hits.keys()) {
        if (this.hits.size <= 10_000) break;
        if (oldest !== key) this.hits.delete(oldest);
      }
    }
    return true;
  }

  reset(key?: string): void {
    if (key === undefined) this.hits.clear();
    else this.hits.delete(key);
  }
}

export interface ProviderCostEstimateInput {
  inputTokens: number;
  outputTokens: number;
  /** Preço contratado informado, em centavos por milhão de tokens. */
  inputCentsPerMillionTokens?: number | undefined;
  outputCentsPerMillionTokens?: number | undefined;
}

/**
 * Estimativa de custo SE um provedor for contratado um dia. Sem preço
 * informado, retorna 0 — o assistente atual é determinístico e nenhum
 * provedor está habilitado ou precificado aqui.
 */
export function estimateProviderCostCents(input: ProviderCostEstimateInput): number {
  const safe = (value: number | undefined): number =>
    value != null && Number.isFinite(value) && value > 0 ? value : 0;
  const cents =
    (safe(input.inputTokens) / 1_000_000) * safe(input.inputCentsPerMillionTokens) +
    (safe(input.outputTokens) / 1_000_000) * safe(input.outputCentsPerMillionTokens);
  return Math.ceil(cents);
}
