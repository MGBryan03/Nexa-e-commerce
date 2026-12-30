import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  addableItems,
  estimateList,
  mergeListsState,
  unavailableItems,
  type ListsState,
  type ShoppingListItem,
} from "./lists-core";

/**
 * Fase 30 — contrato de favoritos/listas, sem backend: lê a migration
 * 0021, o hook/core e a UI como texto (padrão fase26/fase29-contract) e
 * prova o merge/disponibilidade nas regras puras. A migration NÃO foi
 * aplicada; RLS real, RPC com token de verdade e merge sob falha só a
 * homologação em ambiente identificado prova.
 */

const sql = readFileSync("drizzle/migrations/0021_fase30_favoritos_listas.sql", "utf8");
const core = readFileSync("src/lib/lists-core.ts", "utf8");
const lists = readFileSync("src/lib/lists.ts", "utf8");
const favoritos = readFileSync("src/routes/favoritos.tsx", "utf8");
const listas = readFileSync("src/routes/listas.tsx", "utf8");
const compartilhada = readFileSync("src/routes/lista.$token.tsx", "utf8");
const ui = readFileSync("src/components/lists-ui.tsx", "utf8");

const TABLES = ["favorite_products", "shopping_lists", "shopping_list_items"];

/** Recorta o corpo de uma função SQL p/ asserções de escopo. */
function sqlFunction(name: string): string {
  const start = sql.indexOf(`FUNCTION public.${name}(`);
  expect(start, `função ${name} existe`).toBeGreaterThan(-1);
  const end = sql.indexOf("\n$$;", start);
  expect(end, `função ${name} termina`).toBeGreaterThan(start);
  return sql.slice(start, end);
}

/** Recorta um trecho TS entre dois marcadores. */
function slice(src: string, from: string, to: string): string {
  const start = src.indexOf(from);
  expect(start, `trecho ${from} existe`).toBeGreaterThan(-1);
  const end = src.indexOf(to, start);
  expect(end, `trecho ${from} termina em ${to}`).toBeGreaterThan(start);
  return src.slice(start, end);
}

describe("migration 0021 — tabelas, checks e idempotência", () => {
  it("declara não aplicada e cria as três tabelas com RLS", () => {
    expect(sql).toContain("esta migration não foi aplicada");
    for (const table of TABLES) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS public.${table}`);
      expect(sql).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY`);
    }
    expect(sql).not.toMatch(/DROP TABLE/i);
    expect(sql).not.toMatch(/DROP COLUMN/i);
  });

  it("chaves do merge: favorito por usuário+produto, client_key única", () => {
    expect(sql).toContain("PRIMARY KEY (user_id, product_id)");
    expect(sql).toContain("UNIQUE (user_id, client_key)");
    expect(sql).toContain("UNIQUE (list_id, client_key)");
    expect(sql).toContain(
      "client_key text NOT NULL CHECK (char_length(client_key) BETWEEN 1 AND 128)",
    );
  });

  it("item é produto XOR manual, com limites de quantidade/texto", () => {
    expect(sql).toContain("CHECK ((product_id IS NOT NULL) <> (manual_name IS NOT NULL))");
    expect(sql).toContain("quantity integer NOT NULL DEFAULT 1 CHECK (quantity BETWEEN 1 AND 999)");
    expect(sql).toContain("char_length(btrim(name)) BETWEEN 1 AND 80");
    expect(sql).toContain("char_length(btrim(manual_name)) BETWEEN 1 AND 120");
    expect(sql).toContain("note IS NULL OR char_length(note) <= 280");
    // Limites do core batem com os do banco.
    expect(core).toContain("MAX_LIST_QTY = 999");
    expect(core).toContain("MAX_LIST_NAME = 80");
    expect(core).toContain("MAX_MANUAL_NAME = 120");
    expect(core).toContain("MAX_ITEM_NOTE = 280");
  });

  it("consentimento de alerta nasce desligado; preço ao favoritar não é inventado", () => {
    expect(sql).toContain("notify_back_in_stock boolean NOT NULL DEFAULT false");
    expect(sql).toContain("notify_price_drop boolean NOT NULL DEFAULT false");
    expect(sql).toContain("price_at_favorite numeric(10,2)");
    expect(sql).toContain("Só consentimento: nenhum envio nesta fase");
  });
});

describe("migration 0021 — RLS owner-only, anon fora das tabelas", () => {
  it("grant de escrita só authenticated/service_role; anon nenhum nas tabelas", () => {
    expect(sql).toMatch(
      /GRANT SELECT, INSERT, UPDATE, DELETE\s+ON public\.favorite_products, public\.shopping_lists, public\.shopping_list_items\s+TO authenticated/,
    );
    // Único grant p/ anon é o EXECUTE da RPC de leitura compartilhada.
    const anonGrants = sql.match(/GRANT[^;]*TO[^;]*\banon\b[^;]*;/g) ?? [];
    expect(anonGrants).toHaveLength(1);
    expect(anonGrants[0]).toContain("GRANT EXECUTE ON FUNCTION public.get_shared_list(text)");
  });

  it("favoritos e listas: as 4 operações só do dono", () => {
    for (const policy of [
      "Favoritos: ler os próprios",
      "Favoritos: criar os próprios",
      "Favoritos: editar os próprios",
      "Favoritos: apagar os próprios",
      "Listas: ler as próprias",
      "Listas: criar as próprias",
      "Listas: editar as próprias",
      "Listas: apagar as próprias",
    ]) {
      expect(sql).toContain(`CREATE POLICY "${policy}"`);
    }
    // Nenhuma policy libera linha de outro usuário nem papel anon.
    expect(sql).not.toMatch(/CREATE POLICY[^;]*TO anon/);
    expect(sql).not.toMatch(/USING \(true\)/);
    expect(sql).not.toMatch(/WITH CHECK \(true\)/);
    const ownerPolicies = sql.match(/user_id = auth\.uid\(\)/g) ?? [];
    expect(ownerPolicies.length).toBeGreaterThanOrEqual(10);
  });

  it("item só dentro de lista do próprio usuário, leitura e escrita", () => {
    for (const policy of [
      "Itens de lista: ler os próprios",
      "Itens de lista: criar os próprios",
      "Itens de lista: editar os próprios",
      "Itens de lista: apagar os próprios",
    ]) {
      expect(sql).toContain(`CREATE POLICY "${policy}"`);
    }
    const itemPolicies = slice(sql, '"Itens de lista: ler os próprios"', "-- Leitura pública");
    expect(itemPolicies.match(/l\.user_id = auth\.uid\(\)/g)).toHaveLength(5);
    expect(itemPolicies).toContain("l.id = list_id");
  });
});

describe("compartilhamento — só hash no banco, leitura sem PII", () => {
  it("coluna é hash sha256 hex; link ligado exige hash; token único", () => {
    expect(sql).toContain("share_token_hash text CHECK (");
    expect(sql).toContain("share_token_hash ~ '^[0-9a-f]{64}$'");
    expect(sql).toContain("CHECK (NOT share_enabled OR share_token_hash IS NOT NULL)");
    expect(sql).toContain("CREATE UNIQUE INDEX IF NOT EXISTS shopping_lists_share_token_hash_key");
    expect(sql).toContain("WHERE share_token_hash IS NOT NULL");
    // Token em claro nunca é coluna.
    expect(sql).not.toMatch(/^\s+share_token text/m);
    expect(sql).toContain("O token em claro nunca é gravado");
  });

  it("get_shared_list: definer, hash comparado, arquivada/revogada fora", () => {
    const fn = sqlFunction("get_shared_list");
    expect(fn).toContain("SECURITY DEFINER");
    expect(fn).toContain("SET search_path = public");
    expect(fn).toContain("encode(sha256(convert_to(_token, 'UTF8')), 'hex')");
    expect(fn).toContain("l.share_enabled");
    expect(fn).toContain("l.archived_at IS NULL");
    expect(fn).toContain("char_length(_token) NOT BETWEEN 20 AND 200");
    expect(sql).toContain("REVOKE EXECUTE ON FUNCTION public.get_shared_list(text) FROM public");
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.get_shared_list\(text\)\s+TO anon, authenticated, service_role/,
    );
  });

  it("projeção é whitelist sem PII: nome + itens, nada do dono/ids/hash", () => {
    const fn = sqlFunction("get_shared_list");
    for (const field of [
      "'name'",
      "'items'",
      "'product_id'",
      "'manual_name'",
      "'quantity'",
      "'note'",
      "'completed'",
    ]) {
      expect(fn, field).toContain(field);
    }
    for (const forbidden of ["user_id", "client_key", "email", "profiles"]) {
      expect(fn, forbidden).not.toContain(forbidden);
    }
    // share_token_hash/share_enabled/archived_at só filtram (WHERE), nunca
    // são projetados: as chaves dos jsonb_build_object são só a whitelist.
    const projectedKeys = [...fn.matchAll(/jsonb_build_object\(([\s\S]*?)\)/g)].flatMap((m) =>
      [...(m[1] ?? "").matchAll(/'([a-z_]+)',/g)].map((k) => k[1]),
    );
    expect(new Set(projectedKeys)).toEqual(
      new Set(["name", "items", "product_id", "manual_name", "quantity", "note", "completed"]),
    );
  });

  it("cliente gera token forte, grava só o hash e nunca seleciona o hash", () => {
    expect(lists).toContain("new Uint8Array(32)");
    expect(lists).toContain('crypto.subtle.digest("SHA-256"');
    expect(lists).toContain(".update({ share_token_hash: hash, share_enabled: true })");
    expect(lists).toContain("return token;");
    // Revogar limpa hash e desliga juntos; compartilhar exige conta.
    expect(lists).toContain(".update({ share_token_hash: null, share_enabled: false })");
    expect(lists).toContain("Entre na sua conta para compartilhar a lista.");
    // Nenhum select traz o hash de volta p/ o aparelho.
    for (const select of lists.match(/\.select\("[^"]*"\)/g) ?? []) {
      expect(select).not.toContain("share_token_hash");
    }
    expect(lists).toContain("share_token_hash nunca é selecionado");
    // Leitura do link usa o nome de argumento da migration.
    expect(lists).toContain('supabase.rpc("get_shared_list", { _token: trimmed })');
    expect(compartilhada).toContain("getSharedList(token)");
    // UI não reexibe link ativo: rotacionar ou revogar.
    expect(listas).toContain("o link não é exibido de");
    expect(listas).toContain("Revogar link");
  });
});

describe("alertas — consentimento gravado, nenhum envio", () => {
  it("hook só grava preferência; nenhum canal de envio é chamado", () => {
    expect(lists).toContain(
      "Alertas (`setAlert`) gravam só o consentimento; nenhum envio acontece.",
    );
    const setAlert = slice(lists, "const setAlert = useCallback(", "const createList");
    expect(setAlert).toContain("notify_back_in_stock: entry.notifyBackInStock");
    expect(setAlert).toContain("notify_price_drop: entry.notifyPriceDrop");
    for (const src of [sql, lists, core, favoritos, listas, compartilhada, ui]) {
      expect(src).not.toMatch(/from\("notifications"\)/);
      expect(src).not.toMatch(/INSERT INTO public\.notifications/);
      expect(src).not.toMatch(/sendWhatsApp|sendEmail|sendPush|webpush/i);
    }
  });

  it("tela diz que nenhum aviso será enviado por enquanto", () => {
    expect(favoritos).toContain("guardam só a sua preferência");
    expect(favoritos).toContain("nenhum aviso será enviado por enquanto");
    expect(favoritos).toContain("Avisar quando voltar ao estoque");
    expect(favoritos).toContain("Avisar se o preço baixar");
  });
});

const item = (patch: Partial<ShoppingListItem>): ShoppingListItem => ({
  id: "i1",
  listId: "l1",
  productId: "p1",
  manualName: null,
  quantity: 2,
  note: null,
  completed: false,
  clientKey: "k1",
  createdAt: "2026-12-29T00:00:00.000Z",
  updatedAt: "2026-12-29T00:00:00.000Z",
  ...patch,
});

const state = (): ListsState => ({
  favorites: [
    {
      productId: "p1",
      notifyBackInStock: true,
      notifyPriceDrop: false,
      priceAtFavorite: 10,
      createdAt: "2026-12-29T00:00:00.000Z",
    },
  ],
  lists: [
    {
      id: "l1",
      name: "Compra do mês",
      archivedAt: null,
      shareEnabled: true,
      clientKey: "lk1",
      createdAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
      items: [item({})],
    },
  ],
});

describe("merge visitante -> conta idempotente", () => {
  it("repetir o merge não duplica nem soma quantidade", () => {
    const once = mergeListsState(state(), state());
    const twice = mergeListsState(once, state());
    expect(twice).toEqual(once);
    expect(once.lists).toHaveLength(1);
    expect(once.lists[0]!.items).toHaveLength(1);
    expect(once.lists[0]!.items[0]!.quantity).toBe(2);
    expect(once.favorites).toHaveLength(1);
  });

  it("quantidade é o maior valor e consentimento é OR", () => {
    const local = state();
    local.lists[0]!.items[0]!.quantity = 5;
    local.favorites[0]!.notifyBackInStock = false;
    local.favorites[0]!.notifyPriceDrop = true;
    const merged = mergeListsState(state(), local);
    expect(merged.lists[0]!.items[0]!.quantity).toBe(5);
    expect(merged.favorites[0]!.notifyBackInStock).toBe(true);
    expect(merged.favorites[0]!.notifyPriceDrop).toBe(true);
    expect(core).toContain("nunca a soma");
    expect(core).not.toMatch(/quantity:\s*[^,\n]*\+/);
  });

  it("gravação por upsert nas chaves; aparelho só limpa depois do merge", () => {
    const push = slice(lists, "async function pushMerged", "async function loadState");
    expect(push).toContain('{ onConflict: "user_id,product_id" }');
    expect(push).toContain('{ onConflict: "user_id,client_key" }');
    expect(push).toContain('{ onConflict: "list_id,client_key" }');
    // Merge nunca liga/desliga link de compartilhamento.
    expect(push).not.toContain("share_enabled");
    expect(push).not.toContain("share_token_hash");
    const load = slice(
      lists,
      "async function loadState",
      "// ------------------------------------------------------- lista compartilhada",
    );
    expect(load.indexOf("await pushMerged")).toBeGreaterThan(-1);
    expect(load.indexOf("clearLocal()")).toBeGreaterThan(load.indexOf("await pushMerged"));
    expect(load).toContain("repete o mesmo merge idempotente");
  });
});

describe("indisponível nunca silencioso", () => {
  const catalog = new Map([
    ["p1", { id: "p1", price: 10, stock: 3, status: "active" }],
    ["p2", { id: "p2", price: 5, stock: 0, status: "active" }],
  ]);
  const byId = (id: string) => catalog.get(id) as never;

  it("core distingue esgotado/fora do catálogo/manual e separa o resto", () => {
    const items = [
      item({}),
      item({ id: "i2", clientKey: "k2", productId: "p2" }),
      item({ id: "i3", clientKey: "k3", productId: "sumiu" }),
      item({ id: "i4", clientKey: "k4", productId: null, manualName: "Pão" }),
    ];
    expect(unavailableItems(items, byId).map((u) => u.reason)).toEqual([
      "sold_out",
      "not_in_catalog",
    ]);
    const { addable, skipped } = addableItems(items, byId);
    expect(addable).toEqual([{ productId: "p1", quantity: 2 }]);
    expect(skipped.map((i) => i.id)).toEqual(["i2", "i3", "i4"]);
    const estimate = estimateList(items, byId);
    expect(estimate.manualCount).toBe(1);
    expect(estimate.unavailableCount).toBe(1);
  });

  it("UI rotula esgotado/fora do catálogo/manual e relata o que ficou fora", () => {
    for (const src of [favoritos, listas, compartilhada]) {
      expect(src).toContain("Produto fora do catálogo");
      expect(src.toLowerCase()).toContain("esgotado");
      expect(src).toContain("skipped");
    }
    expect(favoritos).toContain("Esgotado no momento");
    expect(favoritos).toContain("Este favorito não está mais à venda nesta loja.");
    expect(favoritos).toContain("Remover favorito");
    expect(listas).toContain("fora do catálogo, fora do estimado");
    expect(listas).toContain("manual(is) sem preço");
    expect(listas).toContain("Relatório do carrinho");
    for (const reason of [
      "item manual, sem produto da loja",
      "fora do catálogo",
      "esgotado no momento",
      "já concluído na lista",
    ]) {
      expect(listas, reason).toContain(reason);
    }
    expect(compartilhada).toContain("(item manual)");
    expect(compartilhada).toContain("(fora do catálogo)");
    expect(compartilhada).toContain("(esgotado)");
    expect(compartilhada).toContain("Nada foi adicionado.");
  });

  it("rotas são noindex e erro de salvamento é honesto", () => {
    for (const src of [favoritos, listas, compartilhada]) {
      // Fase 37: noindex via seoHead (conteúdo final em seo.ts).
      expect(src).toContain("noindex: true");
    }
    expect(ui).toContain("Não foi possível concluir. Tente novamente.");
    expect(compartilhada).toContain("Não foi possível abrir esta lista");
    expect(compartilhada).toContain("Lista não encontrada");
  });
});
