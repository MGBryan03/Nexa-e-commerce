/**
 * Regras puras da Minha Despensa 2.0 (Fase 31): sem banco, sem navegador.
 * O hook em `pantry.ts` cuida de localStorage/Supabase e chama estas funções
 * para normalizar, sincronizar (merge visitante -> conta), estimar e alertar.
 *
 * Princípios (os mesmos desde a primeira despensa):
 * - Nada é estimado a partir de uma única compra: compra não prova consumo.
 *   Projeção de "acabando" só com >= 2 eventos de consumo registrados ou com
 *   a frequência de consumo que o próprio cliente informou.
 * - Validade só alerta quando o cliente informou `expiresOn`; nunca é
 *   deduzida da data de compra/abertura.
 * - Merge é idempotente: repetir a sincronização (rede caiu no meio, dois
 *   aparelhos) nunca duplica item nem infla quantidade. Quantidade é o MAIOR
 *   valor entre as cópias, nunca a soma — somar é papel das RPCs de
 *   importação/reposição no servidor, que têm trava própria de idempotência.
 * - Item arquivado não gera alerta nem sugestão, e não "ressuscita" por
 *   merge com cópia antiga ainda ativa.
 */

/** De onde o item entrou na despensa. */
export type PantrySource =
  "catalog" | "order" | "recipe" | "subscription" | "manual" | "favorite" | "list";

export const PANTRY_SOURCES: readonly PantrySource[] = [
  "catalog",
  "order",
  "recipe",
  "subscription",
  "manual",
  "favorite",
  "list",
];

/** Categoria doméstica (onde/como o item vive em casa), não a do catálogo. */
export type PantryCategory =
  "alimentacao" | "bebidas" | "higiene" | "limpeza" | "geladeira" | "freezer" | "outros";

export const PANTRY_CATEGORIES: readonly PantryCategory[] = [
  "alimentacao",
  "bebidas",
  "higiene",
  "limpeza",
  "geladeira",
  "freezer",
  "outros",
];

export const PANTRY_CATEGORY_LABEL: Record<PantryCategory, string> = {
  alimentacao: "Alimentação",
  bebidas: "Bebidas",
  higiene: "Higiene",
  limpeza: "Limpeza",
  geladeira: "Geladeira",
  freezer: "Freezer",
  outros: "Outros",
};

/** Unidades sugeridas na UI; o campo aceita texto curto normalizado. */
export const PANTRY_UNITS: readonly string[] = ["un", "kg", "g", "l", "ml", "pct", "cx", "dz"];

export type PantryEntry = {
  /** UUID da linha no servidor; ausente enquanto o item só existe no aparelho. */
  id?: string;
  /** Chave gerada no aparelho; idempotência do merge visitante -> conta. */
  clientKey: string;
  /** Produto do catálogo XOR `manualName` — exatamente um dos dois. */
  productId: string | null;
  /** Item digitado à mão ("ração do cachorro"), sem produto do catálogo. */
  manualName: string | null;
  /**
   * Nome visto ao salvar (snapshot). Sobrevive à saída do produto do
   * catálogo: sem ele, item de produto apagado viraria linha sem nome.
   */
  nameSnapshot: string | null;
  /** Quantidade em casa, fracionada (0,5 kg de arroz), entre 0 e 999. */
  qty: number;
  /** Unidade da quantidade ("un", "kg", "l"...), texto curto normalizado. */
  unit: string;
  category: PantryCategory;
  /** Estoque mínimo desejado; null = cliente não definiu. */
  minQty: number | null;
  /** Datas informadas pelo cliente (AAAA-MM-DD); null = não informado. */
  acquiredOn: string | null;
  openedOn: string | null;
  /** Validade informada; é a ÚNICA base de alerta de validade. */
  expiresOn: string | null;
  /**
   * De quantos em quantos dias o cliente consome 1 unidade, segundo ele
   * (ex.: 7 = 1 kg de arroz por semana). null = não informado.
   */
  consumptionFrequencyDays: number | null;
  notes: string | null;
  source: PantrySource;
  /**
   * Quando a quantidade foi informada/confirmada pelo cliente (ISO).
   * É a data-base da projeção: `qty` é o estoque naquele momento.
   */
  informedAt: string | null;
  /** Arquivado sai dos alertas/sugestões sem apagar o histórico. */
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type PantryEventKind =
  | "added"
  | "consumed"
  | "adjusted"
  | "restocked"
  | "order_imported"
  | "archived"
  | "restored"
  | "discarded";

export const PANTRY_EVENT_KINDS: readonly PantryEventKind[] = [
  "added",
  "consumed",
  "adjusted",
  "restocked",
  "order_imported",
  "archived",
  "restored",
  "discarded",
];

/**
 * Movimento registrado na despensa. Só evento `consumed` (delta negativo)
 * alimenta a estimativa de consumo; compra/importação nunca prova consumo.
 */
export type PantryEvent = {
  id?: string;
  /** Item ao qual o evento pertence, pela chave do aparelho. */
  itemClientKey: string;
  productId: string | null;
  nameSnapshot: string | null;
  kind: PantryEventKind;
  /** Variação aplicada (consumo é negativo; ajuste pode ser qualquer sinal). */
  qtyDelta: number;
  /** Quantidade resultante; null quando não se aplica (ex.: arquivar). */
  qtyAfter: number | null;
  note: string | null;
  occurredAt: string;
  createdAt?: string;
};

export type PantryPreferences = {
  /** Chave geral: desligada, nenhum alerta é derivado. */
  alertsEnabled: boolean;
  /** "Acabando" (projeção) e "no mínimo ou abaixo". */
  lowStockAlerts: boolean;
  /** Validade informada vencendo/vencida. */
  expiryAlerts: boolean;
  /** "Acabou, hora de recomprar". */
  repurchaseAlerts: boolean;
  /** Dias de antecedência do aviso de validade. */
  expiryWarningDays: number;
  /** Dias de antecedência do aviso de "acabando". */
  runningOutWarningDays: number;
  defaultCategory: PantryCategory;
  updatedAt?: string;
};

export const DEFAULT_PANTRY_PREFERENCES: PantryPreferences = {
  alertsEnabled: true,
  lowStockAlerts: true,
  expiryAlerts: true,
  repurchaseAlerts: true,
  expiryWarningDays: 7,
  runningOutWarningDays: 7,
  defaultCategory: "outros",
};

/** Estado completo do visitante (localStorage), já normalizado. */
export type PantryGuestState = {
  version: 2;
  items: PantryEntry[];
  events: PantryEvent[];
  preferences: PantryPreferences;
};

export const EMPTY_PANTRY_GUEST_STATE: PantryGuestState = {
  version: 2,
  items: [],
  events: [],
  preferences: { ...DEFAULT_PANTRY_PREFERENCES },
};

/** Pedido no formato usado pela despensa (do servidor ou salvo neste aparelho). */
export type PantryOrder = {
  id: string;
  label: string;
  createdAt: string;
  total: number;
  items: { productId: string; name: string; price: number; qty: number }[];
};

/** Estoque da LOJA considerado baixo na página (não é regra da despensa). */
export const LOW_STOCK_ALERT = 5;
export const MAX_PANTRY_QTY = 999;
export const MAX_PANTRY_MANUAL_NAME = 120;
export const MAX_PANTRY_NOTES = 500;

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Quantidade da despensa: fracionada, entre 0 e 999 (0 = acabou, continua
 * na lista para recompra). Antes da Fase 31 era inteiro entre 1 e 99; o
 * nome/assinatura foram preservados, a faixa é a nova do domínio.
 */
export function clampQty(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return round3(Math.max(0, Math.min(MAX_PANTRY_QTY, n)));
}

/** Alias explícito da faixa nova, para código novo não depender do legado. */
export const clampPantryQty = clampQty;

// ------------------------------------------------------------ normalização

const cleanText = (v: string | null | undefined, max: number): string | null => {
  const t = (v ?? "").replace(/\s+/g, " ").trim().slice(0, max).trim();
  return t ? t : null;
};

const normKeyText = (v: string) =>
  v
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

export const isPantrySource = (v: unknown): v is PantrySource =>
  typeof v === "string" && (PANTRY_SOURCES as readonly string[]).includes(v);

export const isPantryCategory = (v: unknown): v is PantryCategory =>
  typeof v === "string" && (PANTRY_CATEGORIES as readonly string[]).includes(v);

/** Data AAAA-MM-DD real (rejeita 2026-02-31) ou null. */
export function normalizePantryDate(v: string | null | undefined): string | null {
  const t = cleanText(v, 10);
  if (!t || !/^\d{4}-\d{2}-\d{2}$/.test(t)) return null;
  const d = new Date(`${t}T00:00:00.000Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== t ? null : t;
}

/** Timestamp ISO válido ou null. */
export function normalizePantryTimestamp(v: string | null | undefined): string | null {
  const t = cleanText(v, 64);
  if (!t) return null;
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function normalizePantryUnit(v: string | null | undefined): string {
  return cleanText(v, 12)?.toLowerCase() ?? "un";
}

const normalizeFrequency = (v: number | null | undefined): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 1 && v <= 3650 ? round3(v) : null;

const normalizeMinQty = (v: number | null | undefined): number | null =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? clampQty(v) : null;

/** Entrada parcial (UI, servidor, aparelho) antes de virar item válido. */
export type PantryEntryInput = {
  [K in keyof PantryEntry]?: PantryEntry[K] | undefined;
};

export type PantryEventInput = {
  [K in keyof PantryEvent]?: PantryEvent[K] | undefined;
};

export type PantryPreferencesInput = {
  [K in keyof PantryPreferences]?: PantryPreferences[K] | undefined;
};

/**
 * Valida/normaliza um item: produto XOR manual (produto vence se os dois
 * vierem), quantidade fracionada na faixa, datas reais, textos aparados.
 * Devolve null sem produto nem nome manual utilizável — item sem identidade
 * não entra, em vez de virar linha fantasma. `now` só preenche
 * createdAt/updatedAt ausentes; nunca inventa data informada/validade.
 */
export function normalizePantryEntry(
  input: PantryEntryInput,
  now: Date = new Date(),
): PantryEntry | null {
  const productId = cleanText(input.productId, 200);
  const manualName = productId ? null : cleanText(input.manualName, MAX_PANTRY_MANUAL_NAME);
  if (!productId && !manualName) return null;
  const createdAt = normalizePantryTimestamp(input.createdAt) ?? now.toISOString();
  const clientKey =
    cleanText(input.clientKey, 128) ??
    (productId ? `product:${productId}` : `manual:${normKeyText(manualName!)}`);
  return {
    ...(cleanText(input.id, 64) ? { id: cleanText(input.id, 64)! } : {}),
    clientKey,
    productId,
    manualName,
    nameSnapshot: cleanText(input.nameSnapshot, 200) ?? manualName,
    qty: clampQty(input.qty ?? 1),
    unit: normalizePantryUnit(input.unit),
    category: isPantryCategory(input.category) ? input.category : "outros",
    minQty: normalizeMinQty(input.minQty),
    acquiredOn: normalizePantryDate(input.acquiredOn),
    openedOn: normalizePantryDate(input.openedOn),
    expiresOn: normalizePantryDate(input.expiresOn),
    consumptionFrequencyDays: normalizeFrequency(input.consumptionFrequencyDays),
    notes: cleanText(input.notes, MAX_PANTRY_NOTES),
    source: isPantrySource(input.source) ? input.source : productId ? "catalog" : "manual",
    informedAt: normalizePantryTimestamp(input.informedAt),
    archivedAt: normalizePantryTimestamp(input.archivedAt),
    createdAt,
    updatedAt: normalizePantryTimestamp(input.updatedAt) ?? createdAt,
  };
}

export function normalizePantryEvent(input: PantryEventInput): PantryEvent | null {
  const itemClientKey = cleanText(input.itemClientKey, 128);
  const occurredAt = normalizePantryTimestamp(input.occurredAt);
  if (!itemClientKey || !occurredAt) return null;
  if (!(PANTRY_EVENT_KINDS as readonly string[]).includes(input.kind ?? "")) return null;
  const qtyDelta =
    typeof input.qtyDelta === "number" && Number.isFinite(input.qtyDelta)
      ? round3(Math.max(-MAX_PANTRY_QTY, Math.min(MAX_PANTRY_QTY, input.qtyDelta)))
      : 0;
  return {
    ...(cleanText(input.id, 64) ? { id: cleanText(input.id, 64)! } : {}),
    itemClientKey,
    productId: cleanText(input.productId, 200),
    nameSnapshot: cleanText(input.nameSnapshot, 200),
    kind: input.kind as PantryEventKind,
    qtyDelta,
    qtyAfter:
      typeof input.qtyAfter === "number" && Number.isFinite(input.qtyAfter)
        ? clampQty(input.qtyAfter)
        : null,
    note: cleanText(input.note, MAX_PANTRY_NOTES),
    occurredAt,
    ...(normalizePantryTimestamp(input.createdAt)
      ? { createdAt: normalizePantryTimestamp(input.createdAt)! }
      : {}),
  };
}

const clampWarningDays = (v: number | undefined, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(90, Math.round(v))) : fallback;

export function normalizePantryPreferences(
  input?: PantryPreferencesInput | null,
): PantryPreferences {
  const d = DEFAULT_PANTRY_PREFERENCES;
  if (!input) return { ...d };
  return {
    alertsEnabled: input.alertsEnabled ?? d.alertsEnabled,
    lowStockAlerts: input.lowStockAlerts ?? d.lowStockAlerts,
    expiryAlerts: input.expiryAlerts ?? d.expiryAlerts,
    repurchaseAlerts: input.repurchaseAlerts ?? d.repurchaseAlerts,
    expiryWarningDays: clampWarningDays(input.expiryWarningDays, d.expiryWarningDays),
    runningOutWarningDays: clampWarningDays(input.runningOutWarningDays, d.runningOutWarningDays),
    defaultCategory: isPantryCategory(input.defaultCategory)
      ? input.defaultCategory
      : d.defaultCategory,
    ...(normalizePantryTimestamp(input.updatedAt)
      ? { updatedAt: normalizePantryTimestamp(input.updatedAt)! }
      : {}),
  };
}

/** Nome para exibir: manual, snapshot, ou o id como último recurso. */
export function pantryItemName(
  item: Pick<PantryEntry, "manualName" | "nameSnapshot" | "productId">,
): string {
  return item.manualName ?? item.nameSnapshot ?? item.productId ?? "Item da despensa";
}

/** Identidade de conteúdo: mesmo produto ou mesmo nome manual normalizado. */
export function pantryContentKey(item: Pick<PantryEntry, "productId" | "manualName">): string {
  return item.productId ? `p:${item.productId}` : `m:${normKeyText(item.manualName ?? "")}`;
}

// ------------------------------------------------------- estado do visitante

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const asString = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const asNumber = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

function parseEntry(raw: unknown): PantryEntry | null {
  if (!isRecord(raw)) return null;
  // Formato legado (pré-Fase 31): { productId, qty, source } sem datas.
  // createdAt/informedAt ficam na época/null para o merge tratar a cópia
  // legada como a mais antiga e nunca como quantidade recém-informada.
  const legacy = raw["clientKey"] === undefined && raw["createdAt"] === undefined;
  return normalizePantryEntry(
    {
      id: asString(raw["id"]) ?? undefined,
      clientKey: asString(raw["clientKey"]) ?? undefined,
      productId: asString(raw["productId"]),
      manualName: asString(raw["manualName"]),
      nameSnapshot: asString(raw["nameSnapshot"]),
      qty: asNumber(raw["qty"]) ?? 1,
      unit: asString(raw["unit"]) ?? undefined,
      category: isPantryCategory(raw["category"]) ? raw["category"] : undefined,
      minQty: asNumber(raw["minQty"]),
      acquiredOn: asString(raw["acquiredOn"]),
      openedOn: asString(raw["openedOn"]),
      expiresOn: asString(raw["expiresOn"]),
      consumptionFrequencyDays: asNumber(raw["consumptionFrequencyDays"]),
      notes: asString(raw["notes"]),
      source: isPantrySource(raw["source"]) ? raw["source"] : undefined,
      informedAt: asString(raw["informedAt"]),
      archivedAt: asString(raw["archivedAt"]),
      createdAt: asString(raw["createdAt"]) ?? (legacy ? new Date(0).toISOString() : undefined),
      updatedAt: asString(raw["updatedAt"]) ?? undefined,
    },
    legacy ? new Date(0) : new Date(),
  );
}

function parseEvent(raw: unknown): PantryEvent | null {
  if (!isRecord(raw)) return null;
  return normalizePantryEvent({
    id: asString(raw["id"]) ?? undefined,
    itemClientKey: asString(raw["itemClientKey"]) ?? undefined,
    productId: asString(raw["productId"]),
    nameSnapshot: asString(raw["nameSnapshot"]),
    kind: asString(raw["kind"]) as PantryEventKind | undefined,
    qtyDelta: asNumber(raw["qtyDelta"]) ?? 0,
    qtyAfter: asNumber(raw["qtyAfter"]),
    note: asString(raw["note"]),
    occurredAt: asString(raw["occurredAt"]) ?? undefined,
    createdAt: asString(raw["createdAt"]) ?? undefined,
  });
}

function parsePreferences(raw: unknown): PantryPreferences {
  if (!isRecord(raw)) return normalizePantryPreferences();
  return normalizePantryPreferences({
    alertsEnabled: typeof raw["alertsEnabled"] === "boolean" ? raw["alertsEnabled"] : undefined,
    lowStockAlerts: typeof raw["lowStockAlerts"] === "boolean" ? raw["lowStockAlerts"] : undefined,
    expiryAlerts: typeof raw["expiryAlerts"] === "boolean" ? raw["expiryAlerts"] : undefined,
    repurchaseAlerts:
      typeof raw["repurchaseAlerts"] === "boolean" ? raw["repurchaseAlerts"] : undefined,
    expiryWarningDays: asNumber(raw["expiryWarningDays"]) ?? undefined,
    runningOutWarningDays: asNumber(raw["runningOutWarningDays"]) ?? undefined,
    defaultCategory: isPantryCategory(raw["defaultCategory"]) ? raw["defaultCategory"] : undefined,
    updatedAt: asString(raw["updatedAt"]) ?? undefined,
  });
}

/**
 * Lê o estado do visitante tolerando lixo e o formato legado (array puro de
 * {productId, qty, source}): inválido sai fora, duplicado é fundido pelo
 * mesmo merge da sincronização. Nunca lança.
 */
export function parsePantryGuestState(raw: string | unknown | null | undefined): PantryGuestState {
  const empty = (): PantryGuestState => ({
    version: 2,
    items: [],
    events: [],
    preferences: normalizePantryPreferences(),
  });
  if (raw == null || raw === "") return empty();
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return empty();
    }
  }
  if (Array.isArray(parsed)) {
    return {
      ...empty(),
      items: mergePantryItems(
        parsed.flatMap((e) => {
          const entry = parseEntry(e);
          return entry ? [entry] : [];
        }),
        [],
      ),
    };
  }
  if (!isRecord(parsed)) return empty();
  const items = Array.isArray(parsed["items"])
    ? mergePantryItems(
        parsed["items"].flatMap((e) => {
          const entry = parseEntry(e);
          return entry ? [entry] : [];
        }),
        [],
      )
    : [];
  const events = Array.isArray(parsed["events"])
    ? parsed["events"].flatMap((e) => {
        const event = parseEvent(e);
        return event ? [event] : [];
      })
    : [];
  return { version: 2, items, events, preferences: parsePreferences(parsed["preferences"]) };
}

export const serializePantryGuestState = (state: PantryGuestState): string =>
  JSON.stringify({
    version: 2,
    items: mergePantryItems(state.items, []),
    events: state.events.flatMap((e) => {
      const event = normalizePantryEvent(e);
      return event ? [event] : [];
    }),
    preferences: normalizePantryPreferences(state.preferences),
  });

// ------------------------------------------------------------------- merge

const sameIdentity = (a: PantryEntry, b: PantryEntry): boolean =>
  a.clientKey === b.clientKey ||
  (a.productId !== null && a.productId === b.productId) ||
  (a.productId === null &&
    b.productId === null &&
    normKeyText(a.manualName ?? "") === normKeyText(b.manualName ?? "") &&
    normKeyText(a.manualName ?? "") !== "");

/**
 * Funde duas cópias do mesmo item:
 * - quantidade: a MAIOR (nunca soma — repetir o merge não infla);
 * - metadados (categoria, unidade, mínimo, datas, frequência, notas,
 *   origem, nome): os da cópia editada mais recentemente, completando
 *   campos vazios com os da outra para não perder validade/mínimo;
 * - arquivamento segue a cópia mais recente; em empate, arquivado vence
 *   (cópia antiga ativa não ressuscita item arquivado);
 * - id/clientKey da primeira cópia que tiver (a conta é a referência quando
 *   o chamador passa (conta, aparelho));
 * - createdAt: o mais antigo; updatedAt/informedAt: os mais recentes.
 */
function mergeTwo(a: PantryEntry, b: PantryEntry): PantryEntry {
  const newer = b.updatedAt > a.updatedAt ? b : a;
  const older = newer === a ? b : a;
  const archivedAt =
    a.updatedAt === b.updatedAt ? (a.archivedAt ?? b.archivedAt) : newer.archivedAt;
  const informedAt =
    [a.informedAt, b.informedAt]
      .filter((v): v is string => v !== null)
      .sort()
      .at(-1) ?? null;
  return {
    ...((a.id ?? b.id) ? { id: a.id ?? b.id } : {}),
    clientKey: a.clientKey,
    productId: newer.productId,
    manualName: newer.manualName,
    nameSnapshot: newer.nameSnapshot ?? older.nameSnapshot,
    qty: clampQty(Math.max(a.qty, b.qty)),
    unit: newer.unit,
    category: newer.category,
    minQty: newer.minQty ?? older.minQty,
    acquiredOn: newer.acquiredOn ?? older.acquiredOn,
    openedOn: newer.openedOn ?? older.openedOn,
    expiresOn: newer.expiresOn ?? older.expiresOn,
    consumptionFrequencyDays: newer.consumptionFrequencyDays ?? older.consumptionFrequencyDays,
    notes: newer.notes ?? older.notes,
    source: newer.source,
    informedAt,
    archivedAt,
    createdAt: a.createdAt < b.createdAt ? a.createdAt : b.createdAt,
    updatedAt: a.updatedAt > b.updatedAt ? a.updatedAt : b.updatedAt,
  };
}

/**
 * União idempotente de duas listas da despensa. Itens casam por clientKey,
 * por produto ou por nome manual normalizado. merge(merge(a, b), b) é igual
 * a merge(a, b): sincronizar de novo não duplica nem muda nada.
 * Passe (conta, aparelho) para a identidade do servidor prevalecer.
 */
export function mergePantryItems(a: PantryEntry[], b: PantryEntry[]): PantryEntry[] {
  const out: PantryEntry[] = [];
  for (const raw of [...a, ...b]) {
    const created = new Date(raw.createdAt);
    const entry = normalizePantryEntry(
      raw,
      Number.isNaN(created.getTime()) ? new Date(0) : created,
    );
    if (!entry) continue;
    const idx = out.findIndex((e) => sameIdentity(e, entry));
    if (idx === -1) out.push(entry);
    else out[idx] = mergeTwo(out[idx]!, entry);
  }
  return out;
}

/** Nome legado preservado: junta duas listas mantendo a maior quantidade. */
export function mergePantry(a: PantryEntry[], b: PantryEntry[]): PantryEntry[] {
  return mergePantryItems(a, b);
}

// --------------------------------------------------------------- estimativa

const DAY_MS = 86_400_000;
const dateOnly = (d: Date) => d.toISOString().slice(0, 10);
const daysBetweenDates = (from: string, to: string) =>
  Math.round(
    (new Date(`${to}T00:00:00.000Z`).getTime() - new Date(`${from}T00:00:00.000Z`).getTime()) /
      DAY_MS,
  );

export type PantryEstimateStatus =
  | "informed" // quantidade como o cliente informou, sem projeção
  | "estimated" // projetada a partir de consumo/frequência
  | "insufficient_data" // nunca informado e sem base de consumo
  | "empty" // informado que acabou (qty 0)
  | "archived";

export type PantryEstimate = {
  status: PantryEstimateStatus;
  /** Quantidade informada (base), como está no item. */
  qty: number;
  /** Quantidade projetada para agora; null sem base para projetar. */
  estimatedQty: number | null;
  /** Consumo médio em unidades/dia; null sem base. */
  dailyRate: number | null;
  daysRemaining: number | null;
  /** Data estimada em que acaba (AAAA-MM-DD); null sem projeção. */
  runsOutOn: string | null;
  basis: "informed" | "consumption_events" | "frequency" | "none";
  /** Eventos de consumo considerados (compra não conta). */
  consumptionEvents: number;
  informedAt: string | null;
};

const eventBelongsTo = (item: PantryEntry, e: PantryEvent): boolean =>
  e.itemClientKey === item.clientKey || (item.productId !== null && e.productId === item.productId);

/**
 * Ritmo de consumo (unidades/dia) com base honesta:
 * - >= 2 eventos `consumed` em dias distintos: soma consumida depois do
 *   primeiro evento dividida pelo intervalo primeiro->último;
 * - senão, frequência informada pelo cliente (1 unidade a cada N dias);
 * - senão, null. Compra, importação e reposição NUNCA viram ritmo.
 */
function consumptionRate(
  item: PantryEntry,
  events: PantryEvent[],
  now: Date,
): { rate: number | null; basis: PantryEstimate["basis"]; count: number } {
  const consumed = events
    .filter(
      (e) =>
        eventBelongsTo(item, e) &&
        e.kind === "consumed" &&
        e.qtyDelta < 0 &&
        new Date(e.occurredAt).getTime() <= now.getTime(),
    )
    .sort((x, y) => x.occurredAt.localeCompare(y.occurredAt));
  if (consumed.length >= 2) {
    const first = new Date(consumed[0]!.occurredAt).getTime();
    const last = new Date(consumed[consumed.length - 1]!.occurredAt).getTime();
    const spanDays = (last - first) / DAY_MS;
    if (spanDays >= 1) {
      const afterFirst = consumed.slice(1).reduce((s, e) => s + Math.abs(e.qtyDelta), 0);
      if (afterFirst > 0)
        return { rate: afterFirst / spanDays, basis: "consumption_events", count: consumed.length };
    }
  }
  if (item.consumptionFrequencyDays)
    return { rate: 1 / item.consumptionFrequencyDays, basis: "frequency", count: consumed.length };
  return { rate: null, basis: "none", count: consumed.length };
}

/**
 * Quanto provavelmente ainda tem em casa. `qty` é o estoque no momento em
 * que foi informado (`informedAt`, ou `updatedAt` na falta); com ritmo de
 * consumo conhecido, projeta até agora sem passar de `qty` nem abaixo de 0.
 * Sem ritmo: devolve o informado como informado, ou dados insuficientes
 * quando a quantidade nunca foi confirmada pelo cliente.
 */
export function estimatePantryItem(
  item: PantryEntry,
  events: PantryEvent[] = [],
  now: Date = new Date(),
): PantryEstimate {
  const base = {
    qty: item.qty,
    informedAt: item.informedAt,
  };
  if (item.archivedAt)
    return {
      ...base,
      status: "archived",
      estimatedQty: null,
      dailyRate: null,
      daysRemaining: null,
      runsOutOn: null,
      basis: "none",
      consumptionEvents: 0,
    };
  if (item.qty <= 0)
    return {
      ...base,
      status: "empty",
      estimatedQty: 0,
      dailyRate: null,
      daysRemaining: 0,
      runsOutOn: dateOnly(now),
      basis: "informed",
      consumptionEvents: 0,
    };
  const { rate, basis, count } = consumptionRate(item, events, now);
  if (rate === null || rate <= 0)
    return {
      ...base,
      status: item.informedAt ? "informed" : "insufficient_data",
      estimatedQty: item.informedAt ? item.qty : null,
      dailyRate: null,
      daysRemaining: null,
      runsOutOn: null,
      basis: item.informedAt ? "informed" : "none",
      consumptionEvents: count,
    };
  const informedMs = new Date(item.informedAt ?? item.updatedAt).getTime();
  const elapsedDays = Math.max(0, (now.getTime() - informedMs) / DAY_MS);
  const estimatedQty = round3(Math.max(0, Math.min(item.qty, item.qty - rate * elapsedDays)));
  const daysRemaining = round3(estimatedQty / rate);
  return {
    ...base,
    status: "estimated",
    estimatedQty,
    dailyRate: round3(rate),
    daysRemaining,
    runsOutOn: dateOnly(new Date(now.getTime() + daysRemaining * DAY_MS)),
    basis,
    consumptionEvents: count,
  };
}

// ------------------------------------------------------------------ alertas

export type PantryAlertKind =
  "running_out" | "below_minimum" | "expiring" | "expired" | "repurchase";

export type PantryAlert = {
  kind: PantryAlertKind;
  clientKey: string;
  productId: string | null;
  name: string;
  qty: number;
  estimatedQty: number | null;
  minQty: number | null;
  expiresOn: string | null;
  /** Negativo quando já venceu. */
  daysToExpiry: number | null;
  daysRemaining: number | null;
  runsOutOn: string | null;
  severity: "info" | "warning" | "critical";
};

const SEVERITY_ORDER = { critical: 0, warning: 1, info: 2 } as const;

/**
 * Alertas derivados respeitando as preferências:
 * - validade só da data informada (`expiresOn`), vencida ou dentro da janela;
 * - "no mínimo ou abaixo" compara a quantidade efetiva (estimada quando há
 *   projeção, senão a informada) com `minQty`;
 * - "acabando" só com projeção de consumo dentro da janela configurada;
 * - "recompra" quando acabou (qty 0 informado).
 * Arquivado nunca alerta. Chave geral desligada = nenhum alerta.
 */
export function derivePantryAlerts(
  items: PantryEntry[],
  events: PantryEvent[] = [],
  preferences?: PantryPreferencesInput | null,
  now: Date = new Date(),
): PantryAlert[] {
  const prefs = normalizePantryPreferences(preferences);
  if (!prefs.alertsEnabled) return [];
  const today = dateOnly(now);
  const alerts: PantryAlert[] = [];
  for (const item of items) {
    if (item.archivedAt) continue;
    const estimate = estimatePantryItem(item, events, now);
    const effectiveQty = estimate.estimatedQty ?? item.qty;
    const common = {
      clientKey: item.clientKey,
      productId: item.productId,
      name: pantryItemName(item),
      qty: item.qty,
      estimatedQty: estimate.estimatedQty,
      minQty: item.minQty,
      expiresOn: item.expiresOn,
      daysToExpiry: item.expiresOn ? daysBetweenDates(today, item.expiresOn) : null,
      daysRemaining: estimate.daysRemaining,
      runsOutOn: estimate.runsOutOn,
    };
    if (prefs.expiryAlerts && item.expiresOn && item.qty > 0) {
      const days = common.daysToExpiry!;
      if (days < 0) alerts.push({ ...common, kind: "expired", severity: "critical" });
      else if (days <= prefs.expiryWarningDays)
        alerts.push({ ...common, kind: "expiring", severity: days <= 1 ? "critical" : "warning" });
    }
    if (item.qty <= 0) {
      if (prefs.repurchaseAlerts)
        alerts.push({ ...common, kind: "repurchase", severity: "warning" });
      continue;
    }
    if (prefs.lowStockAlerts && item.minQty !== null && effectiveQty <= item.minQty)
      alerts.push({ ...common, kind: "below_minimum", severity: "warning" });
    if (
      prefs.lowStockAlerts &&
      estimate.status === "estimated" &&
      estimate.daysRemaining !== null &&
      estimate.daysRemaining <= prefs.runningOutWarningDays
    )
      alerts.push({
        ...common,
        kind: "running_out",
        severity: estimate.daysRemaining <= 1 ? "critical" : "warning",
      });
  }
  return alerts.sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      (a.daysToExpiry ?? a.daysRemaining ?? 999) - (b.daysToExpiry ?? b.daysRemaining ?? 999) ||
      a.name.localeCompare(b.name),
  );
}

// --------------------------------------------------------------- sugestões

export type ReplenishmentSuggestion = {
  clientKey: string;
  productId: string | null;
  manualName: string | null;
  name: string;
  /** Quantidade sugerida para a lista de compras (editável pelo cliente). */
  suggestedQty: number;
  unit: string;
  reason: "empty" | "below_minimum" | "running_out" | "expired";
  currentQty: number;
  minQty: number | null;
};

/**
 * O que vale pôr na lista de compras: acabou, está no mínimo ou abaixo,
 * a projeção diz que acaba dentro da janela, ou venceu (repor o vencido).
 * A sugestão repõe até o mínimo definido (ou 1 unidade sem mínimo); é
 * ponto de partida editável, não pedido automático. Arquivado fica fora.
 * As janelas vêm das preferências, mas desligar alertas não apaga a
 * sugestão — quem pede a lista quer a lista.
 */
export function replenishmentSuggestions(
  items: PantryEntry[],
  events: PantryEvent[] = [],
  preferences?: PantryPreferencesInput | null,
  now: Date = new Date(),
): ReplenishmentSuggestion[] {
  const prefs = normalizePantryPreferences(preferences);
  const today = dateOnly(now);
  const out: ReplenishmentSuggestion[] = [];
  for (const item of items) {
    if (item.archivedAt) continue;
    const estimate = estimatePantryItem(item, events, now);
    const effectiveQty = estimate.estimatedQty ?? item.qty;
    const expired =
      item.expiresOn !== null && item.qty > 0 && daysBetweenDates(today, item.expiresOn) < 0;
    let reason: ReplenishmentSuggestion["reason"] | null = null;
    if (item.qty <= 0) reason = "empty";
    else if (expired) reason = "expired";
    else if (item.minQty !== null && effectiveQty <= item.minQty) reason = "below_minimum";
    else if (
      estimate.status === "estimated" &&
      estimate.daysRemaining !== null &&
      estimate.daysRemaining <= prefs.runningOutWarningDays
    )
      reason = "running_out";
    if (!reason) continue;
    const target = item.minQty ?? Math.max(item.qty, 1);
    const suggestedQty =
      reason === "expired"
        ? Math.max(1, Math.ceil(item.qty))
        : Math.max(1, Math.ceil(target - effectiveQty));
    out.push({
      clientKey: item.clientKey,
      productId: item.productId,
      manualName: item.manualName,
      name: pantryItemName(item),
      suggestedQty: clampQty(suggestedQty),
      unit: item.unit,
      reason,
      currentQty: effectiveQty,
      minQty: item.minQty,
    });
  }
  const order = { empty: 0, expired: 1, below_minimum: 2, running_out: 3 } as const;
  return out.sort((a, b) => order[a.reason] - order[b.reason] || a.name.localeCompare(b.name));
}

// ------------------------------------------------------------------ receitas

/** Ingrediente no formato mínimo (compatível com `Ingredient` das receitas). */
export type PantryRecipeIngredient = {
  name: string;
  productId?: string | null | undefined;
  amount?: number | undefined;
  unit?: string | undefined;
};

export type PantryRecipeInput = {
  slug?: string | undefined;
  name?: string | undefined;
  ingredients: PantryRecipeIngredient[];
};

export type RecipeCompatibilityLine = {
  name: string;
  productId: string | null;
  status: "have" | "low" | "missing" | "expired" | "archived";
  /** Item da despensa que casou, quando casou. */
  clientKey: string | null;
  qty: number | null;
  unit: string | null;
  neededAmount: number | null;
  neededUnit: string | null;
};

export type RecipeCompatibility = {
  total: number;
  have: number;
  low: number;
  missing: number;
  /** 0..1; "tem pouco" conta metade. Receita sem ingrediente = 1. */
  score: number;
  lines: RecipeCompatibilityLine[];
};

/**
 * Quanto da receita já tem em casa. Casa por produto ou por nome
 * normalizado (manual/snapshot, sem acento/caixa). Quantidade só é
 * comparada com a da receita quando a unidade é a mesma — sem conversão
 * inventada entre kg/g/xícara. Vencido e arquivado não contam como "tem".
 */
export function recipeCompatibility(
  items: PantryEntry[],
  recipe: PantryRecipeInput,
  now: Date = new Date(),
): RecipeCompatibility {
  const today = dateOnly(now);
  const lines: RecipeCompatibilityLine[] = recipe.ingredients.map((ing) => {
    const ingName = normKeyText(ing.name);
    const item =
      items.find((e) => ing.productId && e.productId === ing.productId) ??
      items.find(
        (e) =>
          normKeyText(e.manualName ?? "") === ingName ||
          normKeyText(e.nameSnapshot ?? "") === ingName,
      );
    const common = {
      name: ing.name,
      productId: ing.productId ?? item?.productId ?? null,
      clientKey: item?.clientKey ?? null,
      qty: item?.qty ?? null,
      unit: item?.unit ?? null,
      neededAmount: typeof ing.amount === "number" ? ing.amount : null,
      neededUnit: ing.unit ?? null,
    };
    if (!item || item.qty <= 0) return { ...common, status: "missing" as const };
    if (item.archivedAt) return { ...common, status: "archived" as const };
    if (item.expiresOn && daysBetweenDates(today, item.expiresOn) < 0)
      return { ...common, status: "expired" as const };
    const sameUnit = ing.unit !== undefined && normalizePantryUnit(ing.unit) === item.unit;
    if (
      (sameUnit && typeof ing.amount === "number" && item.qty < ing.amount) ||
      (item.minQty !== null && item.qty <= item.minQty)
    )
      return { ...common, status: "low" as const };
    return { ...common, status: "have" as const };
  });
  const have = lines.filter((l) => l.status === "have").length;
  const low = lines.filter((l) => l.status === "low").length;
  const total = lines.length;
  return {
    total,
    have,
    low,
    missing: total - have - low,
    score: total === 0 ? 1 : round3((have + low * 0.5) / total),
    lines,
  };
}

// ------------------------------------------------- legado: pedidos antigos

export type RunningOut = {
  productId: string;
  name: string;
  lastAt: string;
  avgDays: number;
  daysSince: number;
};

/**
 * "Pode estar acabando" pelo histórico de pedidos (legado, preservado):
 * só quando o cliente comprou o produto em pelo menos 2 pedidos diferentes,
 * e o tempo desde a última compra já passou do intervalo médio entre elas.
 * Nunca estima com uma única compra. Para itens da despensa com consumo
 * registrado, prefira `estimatePantryItem`/`derivePantryAlerts`.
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
  const out: RunningOut[] = [];
  for (const [productId, { name, at }] of dates) {
    if (at.length < 2) continue;
    at.sort((x, y) => x - y);
    const avgDays = (at[at.length - 1]! - at[0]!) / DAY_MS / (at.length - 1);
    if (avgDays < 1) continue;
    const daysSince = (now.getTime() - at[at.length - 1]!) / DAY_MS;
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
