import { describe, expect, it } from "vitest";
import {
  SEARCH_HISTORY_KEY,
  SEARCH_HISTORY_MAX,
  addSearchHistory,
  clearSearchHistory,
  listSearchHistory,
  popularLocal,
  popularLocalSearches,
  removeSearchHistory,
  type SearchHistoryStorage,
} from "./search-history";

const fakeStorage = (initial: Record<string, string> = {}) => {
  const map = new Map(Object.entries(initial));
  const storage: SearchHistoryStorage = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
  return { storage, map };
};

describe("search-history", () => {
  it("usa a chave nexxa:search-history", () => {
    expect(SEARCH_HISTORY_KEY).toBe("nexxa:search-history");
    const { storage, map } = fakeStorage();
    addSearchHistory("arroz", storage);
    expect(map.has("nexxa:search-history")).toBe(true);
  });

  it("lista o mais recente primeiro e persiste no storage injetado", () => {
    const { storage } = fakeStorage();
    addSearchHistory("arroz", storage);
    addSearchHistory("feijão", storage);
    expect(listSearchHistory(storage)).toEqual(["feijão", "arroz"]);
  });

  it("dedupe normalizado: acento/caixa/espaço sobem ao topo sem duplicar", () => {
    const { storage } = fakeStorage();
    addSearchHistory("Feijão Carioca", storage);
    addSearchHistory("arroz", storage);
    const list = addSearchHistory("  feijao   carioca ", storage);
    expect(list).toEqual(["feijao carioca", "arroz"]);
  });

  it("ignora termo vazio ou curto demais", () => {
    const { storage } = fakeStorage();
    addSearchHistory("arroz", storage);
    expect(addSearchHistory("  ", storage)).toEqual(["arroz"]);
    expect(addSearchHistory("a", storage)).toEqual(["arroz"]);
  });

  it(`limita a ${SEARCH_HISTORY_MAX} termos, descartando o mais antigo`, () => {
    const { storage } = fakeStorage();
    for (let i = 1; i <= SEARCH_HISTORY_MAX + 3; i++) addSearchHistory(`termo ${i}`, storage);
    const list = listSearchHistory(storage);
    expect(list).toHaveLength(SEARCH_HISTORY_MAX);
    expect(list[0]).toBe(`termo ${SEARCH_HISTORY_MAX + 3}`);
    expect(list).not.toContain("termo 1");
  });

  it("remove um termo (normalizado) e limpa tudo", () => {
    const { storage } = fakeStorage();
    addSearchHistory("arroz", storage);
    addSearchHistory("feijão", storage);
    expect(removeSearchHistory("FEIJAO", storage)).toEqual(["arroz"]);
    expect(clearSearchHistory(storage)).toEqual([]);
    expect(listSearchHistory(storage)).toEqual([]);
  });

  it("popularLocal usa a contagem real de repetições", () => {
    const { storage } = fakeStorage();
    addSearchHistory("arroz", storage);
    addSearchHistory("feijão", storage);
    addSearchHistory("arroz", storage);
    addSearchHistory("leite", storage);
    addSearchHistory("ARROZ", storage);
    addSearchHistory("feijão", storage);
    expect(popularLocalSearches(5, storage)).toEqual([
      { term: "ARROZ", count: 3 },
      { term: "feijão", count: 2 },
      { term: "leite", count: 1 },
    ]);
    expect(popularLocal(2, storage)).toHaveLength(2);
    expect(popularLocal(storage)).toHaveLength(3);
  });

  it("sem histórico, popular é vazio (nada inventado)", () => {
    const { storage } = fakeStorage();
    expect(popularLocalSearches(5, storage)).toEqual([]);
    expect(listSearchHistory(storage)).toEqual([]);
  });

  it("tolera JSON corrompido e formato legado (array de strings)", () => {
    const corrupt = fakeStorage({ [SEARCH_HISTORY_KEY]: "{oops" });
    expect(listSearchHistory(corrupt.storage)).toEqual([]);
    expect(addSearchHistory("arroz", corrupt.storage)).toEqual(["arroz"]);

    const legacy = fakeStorage({ [SEARCH_HISTORY_KEY]: JSON.stringify(["arroz", "feijão"]) });
    expect(listSearchHistory(legacy.storage)).toEqual(["arroz", "feijão"]);
    expect(popularLocalSearches(5, legacy.storage)).toEqual([
      { term: "arroz", count: 1 },
      { term: "feijão", count: 1 },
    ]);
  });

  it("storages injetados são isolados", () => {
    const a = fakeStorage();
    const b = fakeStorage();
    addSearchHistory("arroz", a.storage);
    expect(listSearchHistory(b.storage)).toEqual([]);
  });
});
