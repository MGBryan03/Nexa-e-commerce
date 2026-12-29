export type Ingredient = {
  name: string;
  amount: number;
  unit: string;
  /** ID do produto do catálogo. Ausente = sem correspondência no Mercado Matos. */
  productId?: string;
  /** Quanto de `unit` vem em 1 unidade vendida do produto (ex.: óleo 900 ml). */
  packAmount?: number;
};

export type Recipe = {
  slug: string;
  name: string;
  description: string;
  emoji: string;
  category: "Pratos principais" | "Doces" | "Lanches";
  minutes: number;
  difficulty: "Fácil" | "Média" | "Difícil";
  servings: number;
  ingredients: Ingredient[];
  steps: string[];
  /** Produtos do catálogo que combinam com a receita. */
  related: string[];
};

export const recipeCategories = ["Pratos principais", "Doces", "Lanches"] as const;

export const recipes: Recipe[] = [
  {
    slug: "strogonoff-de-frango",
    name: "Strogonoff de frango",
    description: "Clássico cremoso para o almoço da família, servido com arroz branco.",
    emoji: "🍛",
    category: "Pratos principais",
    minutes: 40,
    difficulty: "Fácil",
    servings: 4,
    ingredients: [
      { name: "Filé de frango em cubos", amount: 600, unit: "g", productId: "6", packAmount: 1000 },
      { name: "Tomate picado", amount: 200, unit: "g", productId: "2", packAmount: 1000 },
      { name: "Óleo de soja", amount: 30, unit: "ml", productId: "12", packAmount: 900 },
      {
        name: "Arroz branco (acompanhamento)",
        amount: 400,
        unit: "g",
        productId: "10",
        packAmount: 5000,
      },
      { name: "Creme de leite", amount: 200, unit: "g", productId: "225", packAmount: 200 },
      { name: "Cebola", amount: 150, unit: "g", productId: "220", packAmount: 1000 },
      { name: "Ketchup", amount: 3, unit: "colher(es) de sopa", productId: "159", packAmount: 26 },
      { name: "Mostarda", amount: 1, unit: "colher(es) de sopa" },
    ],
    steps: [
      "Tempere o frango com sal e pimenta a gosto.",
      "Aqueça o óleo e doure a cebola picada.",
      "Junte o frango e refogue até dourar por completo.",
      "Acrescente o tomate, o ketchup e a mostarda; cozinhe por 10 minutos.",
      "Desligue o fogo, misture o creme de leite e sirva com arroz.",
    ],
    related: ["7", "14", "3"],
  },
  {
    slug: "bolo-de-cenoura",
    name: "Bolo de cenoura",
    description: "Massa fofinha e laranjinha, perfeita para o café da tarde.",
    emoji: "🥕",
    category: "Doces",
    minutes: 60,
    difficulty: "Média",
    servings: 12,
    ingredients: [
      { name: "Óleo de soja", amount: 240, unit: "ml", productId: "12", packAmount: 900 },
      { name: "Cenoura", amount: 300, unit: "g", productId: "148", packAmount: 1000 },
      { name: "Ovos", amount: 4, unit: "un", productId: "134", packAmount: 20 },
      { name: "Açúcar", amount: 400, unit: "g", productId: "187", packAmount: 5000 },
      { name: "Farinha de trigo", amount: 2.5, unit: "xícara(s)" },
      { name: "Fermento em pó", amount: 1, unit: "colher(es) de sopa" },
    ],
    steps: [
      "Preaqueça o forno a 180 °C e unte uma forma.",
      "Bata no liquidificador a cenoura, os ovos e o óleo.",
      "Em uma tigela, misture o açúcar e a farinha; junte o creme batido.",
      "Acrescente o fermento e misture delicadamente.",
      "Asse por cerca de 40 minutos ou até o palito sair limpo.",
    ],
    related: ["13", "21", "9"],
  },
  {
    slug: "macarrao-ao-molho-de-tomate",
    name: "Macarrão ao molho de tomate",
    description: "Molho caseiro de tomates frescos, rápido e cheio de sabor.",
    emoji: "🍝",
    category: "Pratos principais",
    minutes: 30,
    difficulty: "Fácil",
    servings: 4,
    ingredients: [
      { name: "Tomate italiano maduro", amount: 800, unit: "g", productId: "2", packAmount: 1000 },
      { name: "Óleo de soja", amount: 30, unit: "ml", productId: "12", packAmount: 900 },
      {
        name: "Queijo mussarela ralado",
        amount: 100,
        unit: "g",
        productId: "22",
        packAmount: 1000,
      },
      { name: "Macarrão espaguete", amount: 500, unit: "g" },
      { name: "Cebola", amount: 150, unit: "g", productId: "220", packAmount: 1000 },
      { name: "Alho", amount: 10, unit: "g", productId: "219", packAmount: 1000 },
    ],
    steps: [
      "Cozinhe o macarrão em água fervente com sal até ficar al dente.",
      "Aqueça o óleo e refogue a cebola e o alho picados.",
      "Junte os tomates picados e cozinhe por 15 minutos, amassando.",
      "Acerte o sal, misture o macarrão escorrido e finalize com o queijo.",
    ],
    related: ["17", "15"],
  },
  {
    slug: "sanduiche-natural",
    name: "Sanduíche natural",
    description: "Lanche leve com presunto, queijo e salada fresquinha.",
    emoji: "🥪",
    category: "Lanches",
    minutes: 15,
    difficulty: "Fácil",
    servings: 2,
    ingredients: [
      { name: "Pão francês", amount: 100, unit: "g", productId: "8", packAmount: 1000 },
      { name: "Presunto cozido", amount: 100, unit: "g", productId: "24", packAmount: 1000 },
      { name: "Queijo mussarela", amount: 80, unit: "g", productId: "22", packAmount: 1000 },
      { name: "Alface crespa", amount: 0.25, unit: "un", productId: "3", packAmount: 1 },
      { name: "Tomate em rodelas", amount: 100, unit: "g", productId: "2", packAmount: 1000 },
      { name: "Maionese", amount: 2, unit: "colher(es) de sopa", productId: "127", packAmount: 66 },
      { name: "Cenoura ralada", amount: 50, unit: "g", productId: "148", packAmount: 1000 },
    ],
    steps: [
      "Corte os pães ao meio e passe a maionese.",
      "Monte com alface, tomate, cenoura, presunto e queijo.",
      "Feche, corte ao meio e sirva em seguida.",
    ],
    related: ["15", "17", "4"],
  },
];

export const findRecipe = (slug: string) => recipes.find((r) => r.slug === slug);

export const scaleAmount = (amount: number, base: number, target: number) =>
  (amount * target) / base;

/** Quantas unidades vendidas do produto são necessárias (sempre inteiras, mínimo 1). */
export const packsNeeded = (amount: number, packAmount = 1) =>
  Math.max(1, Math.ceil(Number((amount / packAmount).toFixed(6))));

export const formatAmount = (n: number) =>
  n.toLocaleString("pt-BR", { maximumFractionDigits: n < 10 ? 2 : 0 });
