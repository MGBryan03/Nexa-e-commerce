import { describe, expect, it } from "vitest";
import type { Product } from "@/data/products";
import {
  SEARCH_SYNONYMS,
  SORTS,
  applyFilters,
  didYouMean,
  editDistance,
  filtersToSearch,
  hasActiveFilters,
  parseCatalogSearch,
  scoreProduct,
  searchProducts,
  suggestTerms,
  typoThreshold,
  type CatalogFilters,
} from "./catalog-search";

const P = (o: Partial<Product> & { id: string; name: string }): Product =>
  ({
    brand: "Marca",
    category: "mercearia",
    price: 10,
    unit: "un",
    emoji: "🛒",
    stock: null,
    ...o,
  }) as Product;
const products = [
  P({ id: "1", name: "Arroz Branco Tipo 1", brand: "Camil", price: 25 }),
  P({ id: "2", name: "Feijão Carioca", brand: "Kicaldo", price: 8, oldPrice: 10 }),
  P({
    id: "3",
    name: "Leite Integral",
    brand: "Itambé",
    category: "laticinios",
    price: 5,
    stock: 0,
  }),
  P({
    id: "4",
    name: "Pão de Forma Sem Glúten",
    brand: "Wickbold",
    category: "padaria",
    price: 15,
    oldPrice: 30,
    glutenFree: true,
  }),
];
const cats = [
  { slug: "laticinios", name: "Laticínios", emoji: "🥛" },
  { slug: "padaria", name: "Padaria", emoji: "🥖" },
  { slug: "bebidas", name: "Refrigerantes", emoji: "🥤" },
];
const base: CatalogFilters = {
  q: "",
  cats: [],
  brands: [],
  subcats: [],
  units: [],
  offers: false,
  available: false,
  hideOutOfStock: false,
  favoritesOnly: false,
  recentOnly: false,
  view: "grid",
  diets: [],
  sort: "relevance",
  page: 1,
  pageSize: 12,
};
const ids = (list: Product[]) => list.map((p) => p.id);

describe("busca", () => {
  it("ignora maiúsculas e acentos", () =>
    expect(searchProducts(products, "FEIJAO")[0]?.id).toBe("2"));
  it("encontra por marca", () =>
    expect(searchProducts(products, "camil").map((p) => p.id)).toEqual(["1"]));
  it("encontra pelo nome do departamento", () =>
    expect(searchProducts(products, "laticinios", cats).map((p) => p.id)).toEqual(["3"]));
  it("aceita partes de palavras em qualquer ordem", () =>
    expect(searchProducts(products, "tipo arr").map((p) => p.id)).toEqual(["1"]));
  it("parcial no meio da palavra", () =>
    expect(ids(searchProducts(products, "roz"))).toEqual(["1"]));
  it("sem resultado quando uma palavra não bate", () =>
    expect(searchProducts(products, "arroz chocolate")).toEqual([]));
  it("sugere departamentos e marcas", () =>
    expect(suggestTerms(products, cats, "pad").map((s) => s.label)).toEqual(["Padaria"]));
});

describe("erro de digitação (Levenshtein)", () => {
  it("arros encontra arroz", () => expect(ids(searchProducts(products, "arros"))).toEqual(["1"]));
  it("transposição de letras vizinhas", () =>
    expect(ids(searchProducts(products, "arrzo"))).toEqual(["1"]));
  it("termo longo tolera 2 edições", () =>
    expect(ids(searchProducts([P({ id: "c", name: "Chocolate ao Leite" })], "chocolatti"))).toEqual(
      ["c"],
    ));
  it("sem falso positivo em termo curto", () => {
    const list = [P({ id: "u", name: "Uva Thompson" }), P({ id: "o", name: "Ovo Branco" })];
    expect(ids(searchProducts(list, "uva"))).toEqual(["u"]);
    expect(searchProducts([P({ id: "s", name: "Sol de Verão" })], "sal")).toEqual([]);
  });
  it("limiar por tamanho", () => {
    expect(typoThreshold("uva")).toBe(0);
    expect(typoThreshold("arros")).toBe(1);
    expect(typoThreshold("chocolate")).toBe(2);
    expect(editDistance("arros", "arroz")).toBe(1);
    expect(editDistance("arrzo", "arroz")).toBe(1);
  });
  it("exato vale mais que erro de digitação", () => {
    const list = [
      P({ id: "typo", name: "Arros Integral" }),
      P({ id: "exact", name: "Arroz Branco" }),
    ];
    expect(ids(searchProducts(list, "arroz"))).toEqual(["exact", "typo"]);
  });
});

describe("sinônimos comerciais", () => {
  const drinks = [
    P({ id: "coca", name: "Coca-Cola 2L", brand: "Coca-Cola", category: "bebidas" }),
    P({ id: "refri", name: "Refrigerante de Cola 2L", brand: "Genérica", category: "bebidas" }),
    P({ id: "bisc", name: "Biscoito Recheado", brand: "Genérica" }),
  ];
  it("exporta o mapa padrão", () => {
    expect(SEARCH_SYNONYMS["refri"]).toContain("refrigerante");
    expect(SEARCH_SYNONYMS["coca"]?.join(" ")).toContain("coca cola");
  });
  it("refri encontra refrigerante", () =>
    expect(ids(searchProducts(drinks, "refri"))).toContain("refri"));
  it("coca encontra Coca-Cola", () => expect(ids(searchProducts(drinks, "coca"))[0]).toBe("coca"));
  it("bolacha encontra biscoito (e vice-versa)", () => {
    expect(ids(searchProducts(drinks, "bolacha"))).toEqual(["bisc"]);
    expect(ids(searchProducts([P({ id: "b", name: "Bolacha Maria" })], "biscoito"))).toEqual(["b"]);
  });
  it("sinônimo da frase inteira", () =>
    expect(ids(searchProducts([P({ id: "d", name: "Detergente Neutro" })], "lava loucas"))).toEqual(
      ["d"],
    ));
  it("mapa customizado mescla sobre o padrão (mapa ou { synonyms })", () => {
    const list = [P({ id: "x", name: "Shampoo Neutro" }), ...drinks];
    expect(ids(searchProducts(list, "xampu", [], { xampu: ["shampoo"] }))).toEqual(["x"]);
    expect(ids(searchProducts(list, "xampu", [], { synonyms: { xampu: ["shampoo"] } }))).toEqual([
      "x",
    ]);
    expect(ids(searchProducts(list, "refri", [], { xampu: ["shampoo"] }))).toContain("refri");
  });
});

describe("campos buscáveis e relevância", () => {
  const rich = P({
    id: "rich",
    name: "Granola Artesanal",
    brand: "Vida Leve",
    category: "mercearia",
    categoryName: "Mercearia Seca",
    subcategory: "Grãos e Cereais",
    sku: "ABC-123",
    ean: "7891234567890",
    vegan: true,
    organic: true,
    highProtein: true,
    details: { ingredients: "aveia, castanha de caju e mel", description: "Crocante e natural" },
  });
  it("subcategoria, categoryName e detalhes", () => {
    expect(ids(searchProducts([rich], "graos"))).toEqual(["rich"]);
    expect(ids(searchProducts([rich], "mercearia seca"))).toEqual(["rich"]);
    expect(ids(searchProducts([rich], "caju"))).toEqual(["rich"]);
    expect(ids(searchProducts([rich], "crocante"))).toEqual(["rich"]);
  });
  it("características diet", () => {
    expect(ids(searchProducts([rich], "vegano"))).toEqual(["rich"]);
    expect(ids(searchProducts([rich], "organico"))).toEqual(["rich"]);
    expect(ids(searchProducts([rich], "proteico"))).toEqual(["rich"]);
  });
  it("SKU e EAN exatos vão para o topo", () => {
    const decoy = P({ id: "decoy", name: "ABC 123 Biscoito" });
    expect(ids(searchProducts([decoy, rich], "ABC-123"))[0]).toBe("rich");
    expect(ids(searchProducts([decoy, rich], "7891234567890"))[0]).toBe("rich");
  });
  it("fragmento de EAN/SKU encontra", () => {
    expect(ids(searchProducts([rich], "345678"))).toEqual(["rich"]);
    expect(ids(searchProducts([rich], "abc12"))).toEqual(["rich"]);
  });
  it("frase exata do nome acima de palavras espalhadas", () => {
    const list = [
      P({ id: "scattered", name: "Integral Leite Desnatado" }),
      P({ id: "exact", name: "Leite Integral" }),
      P({ id: "contains", name: "Bebida Leite Integral Cremosa" }),
    ];
    expect(ids(searchProducts(list, "leite integral"))).toEqual(["exact", "contains", "scattered"]);
  });
});

describe("sem lactose / sem glúten: boost, sem excluir o comum", () => {
  const milks = [
    P({ id: "comum", name: "Leite Integral", category: "laticinios" }),
    P({ id: "zero-nome", name: "Leite Zero Lactose", category: "laticinios" }),
    P({ id: "zero-flag", name: "Leite Desnatado", category: "laticinios", lactoseFree: true }),
  ];
  it("leite sem lactose prioriza zero lactose e mantém o comum por último", () => {
    const result = ids(searchProducts(milks, "leite sem lactose"));
    expect(result).toHaveLength(3);
    expect(result[2]).toBe("comum");
    expect(result.slice(0, 2).sort()).toEqual(["zero-flag", "zero-nome"]);
  });
  it("só 'sem lactose' filtra pela característica", () =>
    expect(ids(searchProducts(milks, "sem lactose")).sort()).toEqual(["zero-flag", "zero-nome"]));
  it("leite comum continua encontrável sem a frase", () =>
    expect(ids(searchProducts(milks, "leite integral"))).toEqual(["comum"]));
});

describe("inativos e arquivados", () => {
  const list = [
    P({ id: "ativo", name: "Arroz Branco", brand: "Camil" }),
    P({ id: "inativo", name: "Arroz Integral", brand: "Fantasma", status: "inactive" }),
    P({ id: "arquivado", name: "Arroz Parboilizado", brand: "Fantasma", status: "archived" }),
  ];
  it("fora da busca, da vitrine e dos filtros", () => {
    expect(ids(searchProducts(list, "arroz"))).toEqual(["ativo"]);
    expect(ids(searchProducts(list, ""))).toEqual(["ativo"]);
    expect(ids(applyFilters(list, base))).toEqual(["ativo"]);
    expect(scoreProduct(list[1]!, "arroz")).toBe(0);
  });
  it("fora das sugestões e do vocabulário", () => {
    expect(suggestTerms(list, [], "fantasma")).toEqual([]);
    expect(didYouMean(list, [], "parboilisado")).toEqual([]);
  });
});

describe("filtros e ordenação", () => {
  it("faixa de preço", () =>
    expect(applyFilters(products, { ...base, min: 8, max: 15 }).map((p) => p.id)).toEqual([
      "2",
      "4",
    ]));
  it("só ofertas", () =>
    expect(applyFilters(products, { ...base, offers: true }).map((p) => p.id)).toEqual(["2", "4"]));
  it("só disponíveis", () =>
    expect(applyFilters(products, { ...base, available: true }).map((p) => p.id)).not.toContain(
      "3",
    ));
  it("sem glúten", () =>
    expect(applyFilters(products, { ...base, diets: ["glutenFree"] }).map((p) => p.id)).toEqual([
      "4",
    ]));
  it("menor preço", () =>
    expect(applyFilters(products, { ...base, sort: "price-asc" })[0]?.id).toBe("3"));
  it("maior desconto", () =>
    expect(applyFilters(products, { ...base, sort: "discount" })[0]?.id).toBe("4"));

  const shelf = [
    P({
      id: "a",
      name: "Arroz Branco",
      brand: "Camil",
      subcategory: "Grãos",
      unit: "kg",
      price: 20,
      oldPrice: 25,
      vegan: true,
    }),
    P({
      id: "b",
      name: "Arroz Integral",
      brand: "Camil",
      subcategory: "Grãos",
      unit: "kg",
      price: 22,
    }),
    P({
      id: "c",
      name: "Feijão Carioca",
      brand: "Kicaldo",
      subcategory: "Grãos",
      unit: "kg",
      price: 8,
    }),
    P({
      id: "d",
      name: "Leite de Aveia",
      brand: "Vida Leve",
      category: "laticinios",
      details: { subcategory: "Bebidas Vegetais" },
      unit: "L",
      price: 12,
      vegan: true,
    }),
  ];
  it("subcategoria (campo ou details, sem acento/caixa) e unidade", () => {
    expect(ids(applyFilters(shelf, { ...base, subcats: ["graos"] }))).toEqual(["a", "b", "c"]);
    expect(ids(applyFilters(shelf, { ...base, subcats: ["Bebidas Vegetais"] }))).toEqual(["d"]);
    expect(ids(applyFilters(shelf, { ...base, units: ["l"] }))).toEqual(["d"]);
    expect(ids(applyFilters(shelf, { ...base, units: ["kg", "L"] }))).toHaveLength(4);
  });
  it("filtros combinados", () =>
    expect(
      ids(
        applyFilters(shelf, {
          ...base,
          q: "arroz",
          cats: ["mercearia"],
          brands: ["Camil"],
          subcats: ["Grãos"],
          units: ["kg"],
          min: 10,
          max: 30,
          offers: true,
          available: true,
          diets: ["vegan"],
        }),
      ),
    ).toEqual(["a"]));
  it("hasActiveFilters enxerga subcategoria e unidade", () => {
    expect(hasActiveFilters(base)).toBe(false);
    expect(hasActiveFilters({ ...base, subcats: ["Grãos"] })).toBe(true);
    expect(hasActiveFilters({ ...base, units: ["kg"] })).toBe(true);
    expect(hasActiveFilters({ ...base, sort: "popularity" })).toBe(false);
  });
});

describe("ordenação Mais vendidos (popularity)", () => {
  it("está em SORTS", () =>
    expect(SORTS.find((s) => s.id === "popularity")?.label).toBe("Mais vendidos"));
  it("popularidade desc; sem dado empata e cai para nome", () => {
    const list = [
      P({ id: "sem-dado-b", name: "Banana" }),
      P({ id: "top", name: "Zebra Doce", popularity: 100 }),
      P({ id: "sem-dado-a", name: "Abacaxi" }),
      P({ id: "meio", name: "Maçã", popularity: 10 }),
    ];
    expect(ids(applyFilters(list, { ...base, sort: "popularity" }))).toEqual([
      "top",
      "meio",
      "sem-dado-a",
      "sem-dado-b",
    ]);
  });
  it("empate de popularidade usa relevância da busca", () => {
    const list = [
      P({ id: "marca", name: "Biscoito Recheado", brand: "Arroz", popularity: 5 }),
      P({ id: "nome", name: "Arroz Branco", brand: "Camil", popularity: 5 }),
    ];
    expect(ids(applyFilters(list, { ...base, q: "arroz", sort: "popularity" }))).toEqual([
      "nome",
      "marca",
    ]);
  });
  it("sem nenhum dado, ordem é a relevância honesta da busca", () => {
    const list = [
      P({ id: "marca", name: "Biscoito Recheado", brand: "Arroz" }),
      P({ id: "nome", name: "Arroz Branco", brand: "Camil" }),
    ];
    expect(ids(applyFilters(list, { ...base, q: "arroz", sort: "popularity" }))).toEqual(
      ids(searchProducts(list, "arroz")),
    );
  });
});

describe("codec de URL", () => {
  const full: CatalogFilters = {
    q: "leite sem lactose",
    cats: ["laticinios", "padaria"],
    brands: ["Itambé"],
    subcats: ["Grãos"],
    units: ["kg", "L"],
    min: 5,
    max: 50.5,
    offers: true,
    available: true,
    hideOutOfStock: true,
    favoritesOnly: true,
    recentOnly: true,
    view: "list",
    diets: ["lactoseFree", "vegan"],
    sort: "popularity",
    page: 3,
    pageSize: 24,
  };
  it("roundtrip completo", () => {
    const search = filtersToSearch(full);
    expect(search).toEqual({
      q: "leite sem lactose",
      cat: "laticinios,padaria",
      brand: "Itambé",
      sub: "Grãos",
      unit: "kg,L",
      min: "5",
      max: "50.5",
      offers: "1",
      available: "1",
      "sem-esgotados": "1",
      favoritos: "1",
      recentes: "1",
      visao: "lista",
      diet: "lactoseFree,vegan",
      sort: "popularity",
      pagina: "3",
      tamanho: "24",
    });
    expect(parseCatalogSearch(search)).toEqual(full);
  });
  it("omite vazios e o padrão", () => {
    expect(filtersToSearch(base)).toEqual({});
    expect(parseCatalogSearch({})).toEqual({ ...base, min: undefined, max: undefined });
  });
  it("aceita array ou string csv, com espaços e duplicados", () => {
    const f = parseCatalogSearch({
      cat: ["mercearia, padaria", "mercearia"],
      brand: "Camil, Kicaldo",
      sub: ["Grãos"],
      unit: "kg",
      diet: ["vegan", "organic,vegan"],
    });
    expect(f.cats).toEqual(["mercearia", "padaria"]);
    expect(f.brands).toEqual(["Camil", "Kicaldo"]);
    expect(f.subcats).toEqual(["Grãos"]);
    expect(f.units).toEqual(["kg"]);
    expect(f.diets).toEqual(["vegan", "organic"]);
  });
  it("valida sort, diet, números e flags inválidos", () => {
    const f = parseCatalogSearch({
      q: 42,
      sort: "barato",
      diet: "vegan,keto,,",
      min: "abc",
      max: -10,
      offers: "sim",
      available: "0",
    });
    expect(f.q).toBe("42");
    expect(f.sort).toBe("relevance");
    expect(f.diets).toEqual(["vegan"]);
    expect(f.min).toBeUndefined();
    expect(f.max).toBeUndefined();
    expect(f.offers).toBe(false);
    expect(f.available).toBe(false);
  });
  it("página/tamanho: padrão omitido, inválido volta ao padrão", () => {
    expect(filtersToSearch({ ...base, page: 1, pageSize: 12 })).toEqual({});
    expect(filtersToSearch({ ...base, page: 2, pageSize: 24 })).toEqual({
      pagina: "2",
      tamanho: "24",
    });
    expect(parseCatalogSearch({ pagina: "4", tamanho: "24" })).toMatchObject({
      page: 4,
      pageSize: 24,
    });
    expect(parseCatalogSearch({ pagina: "-2", tamanho: "20" })).toMatchObject({
      page: 1,
      pageSize: 12,
    });
    expect(parseCatalogSearch({ pagina: "abc", tamanho: "999" })).toMatchObject({
      page: 1,
      pageSize: 12,
    });
  });
  it("números como number/string, vírgula decimal e min>max corrigido", () => {
    const f = parseCatalogSearch({ min: "50,50", max: 10, offers: true, available: 1 });
    expect(f.min).toBe(10);
    expect(f.max).toBe(50.5);
    expect(f.offers).toBe(true);
    expect(f.available).toBe(true);
  });
});

describe("didYouMean e suggestTerms", () => {
  it("corrige a partir do vocabulário real", () => {
    expect(didYouMean(products, cats, "arros")).toEqual(["Arroz"]);
    expect(didYouMean(products, cats, "arros bramco")).toEqual(["Arroz Branco"]);
    expect(didYouMean(products, cats, "feijap")).toEqual(["Feijão"]);
  });
  it("sem sugestão para termo existente, curto ou distante", () => {
    expect(didYouMean(products, cats, "arroz")).toEqual([]);
    expect(didYouMean(products, cats, "uva")).toEqual([]);
    expect(didYouMean(products, cats, "xilofone")).toEqual([]);
  });
  it("respeita o máximo", () => {
    const list = [
      P({ id: "1", name: "Chocolate Preto" }),
      P({ id: "2", name: "Chocolata Amarga" }),
      P({ id: "3", name: "Chocolato Branco" }),
    ];
    expect(didYouMean(list, [], "chocolati", 2)).toHaveLength(2);
  });
  it("suggestTerms por erro de digitação e sinônimo", () => {
    expect(suggestTerms(products, cats, "padaira").map((s) => s.label)).toEqual(["Padaria"]);
    expect(suggestTerms(products, cats, "refri").map((s) => s.label)).toEqual(["Refrigerantes"]);
    expect(suggestTerms(products, cats, "camila").map((s) => s.label)).toEqual(["Camil"]);
  });
});
