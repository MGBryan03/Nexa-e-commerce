#!/usr/bin/env node
/**
 * Prova PGlite da cadeia de migrations até a 0037 (Fase 24 backend):
 * disponibilidade comercial 10/3/7=0 em catálogo/busca/variação,
 * desconhecido ≠ indisponível, CSV transacional com rollback e
 * histórico, pausa completa com reabertura automática, paginação
 * administrativa e demanda de busca do BI. Não toca banco real.
 *
 * Uso: node scripts/test-fase24-0037.mjs
 */
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migrationsDir = path.join(root, "drizzle", "migrations");

let passed = 0;
function assert(cond, label, extra = "") {
  if (!cond) throw new Error(`FALHOU: ${label} ${extra}`);
  passed += 1;
  console.log(`ok: ${label}`);
}
const eq = (a, b, label) => assert(String(a) === String(b), label, `(obtido ${a}, esperado ${b})`);

const db = new PGlite({ extensions: { pg_trgm } });
const q = async (sql, params) => (await db.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0];
async function expectFail(sql, params, pattern, label) {
  try {
    await db.query(sql, params);
  } catch (e) {
    assert(pattern.test(String(e.message || e)), label, `(erro: ${e.message})`);
    return;
  }
  throw new Error(`FALHOU: ${label} (não deu erro)`);
}

await db.exec(`
create role anon; create role authenticated; create role service_role;
create role supabase_admin;
create schema auth;
create table auth.users (
  id uuid primary key, email text,
  raw_user_meta_data jsonb default '{}'::jsonb,
  created_at timestamptz default now());
create or replace function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.sub', true),'')::uuid $$;
create or replace function auth.jwt() returns jsonb language sql stable as
  $$ select coalesce(nullif(current_setting('request.jwt.claims', true),''),'{}')::jsonb $$;
create or replace function auth.role() returns text language sql stable as
  $$ select coalesce(auth.jwt()->>'role','anon') $$;
create schema if not exists extensions;
create schema if not exists storage;
create table storage.buckets (
  id text primary key, name text, public boolean default false,
  file_size_limit bigint, allowed_mime_types text[]);
create table storage.objects (
  id uuid primary key default gen_random_uuid(), bucket_id text,
  name text, owner uuid, metadata jsonb);
alter table storage.objects enable row level security;
`);

const files = fs
  .readdirSync(migrationsDir)
  .filter((f) => f.endsWith(".sql"))
  .sort();
const file0037 = files.find((f) => f.startsWith("0037_"));
assert(file0037, "migration 0037 existe");
for (const f of files) {
  await db.exec(fs.readFileSync(path.join(migrationsDir, f), "utf8"));
}
console.log(`ok: cadeia completa aplicada (${files.length} migrations)`);
await db.exec(fs.readFileSync(path.join(migrationsDir, file0037), "utf8"));
console.log("ok: migration 0037 reaplicada (idempotente)");

const store = await one("select id, slug from public.stores where active");
assert(store, "loja única ativa existe");
const category = await one("select slug from public.categories order by slug limit 1");
await db.query(
  `update public.delivery_settings
   set min_order = 0, min_lead_minutes = 0, max_days_ahead = 30 where id`,
);
await db.query(
  `insert into public.delivery_slots (id, label, start_hour, end_hour, capacity, weekdays, active)
   values ('slot-0037', 'Teste', 0, 23, 100, array[0,1,2,3,4,5,6], true)
   on conflict (id) do update set active = true, capacity = 100, weekdays = array[0,1,2,3,4,5,6]`,
);
const mkProduct = (id, stock, name = `Produto ${id}`) =>
  db.query(
    `insert into public.products
       (id, name, brand, category_slug, price, unit, emoji, stock, active, status, slug, store_id)
     values ($1, $2, 'Marca', $3, 10, 'un', '🛒', $4, true, 'active', $1, $5)`,
    [id, name, category.slug, stock, store.id],
  );
const adminId = "22222222-2222-4222-8222-222222222222";
await db.query("insert into auth.users (id, email) values ($1, 'admin@teste.local')", [adminId]);
await db.query(
  "insert into public.user_roles (user_id, role) values ($1, 'admin') on conflict do nothing",
  [adminId],
);
const asAdmin = async () => {
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [adminId]);
  await db.query("select set_config('request.jwt.claims', $1, false)", [
    JSON.stringify({ sub: adminId, role: "authenticated" }),
  ]);
};
const asAnon = async () => {
  await db.query("select set_config('request.jwt.claim.sub', '', false)");
  await db.query("select set_config('request.jwt.claims', '{}', false)");
};
const tomorrow = (await one("select (current_date + 1)::text as d")).d;
const placeOrder = (key, phone, items) =>
  one(
    `select public.place_order($1::uuid, null, 'Cliente Teste', $2,
       '01001000', 'Rua Teste, 1', $3::date, 'slot-0037', 'pix', null, $4::jsonb) as r`,
    [key, phone, tomorrow, JSON.stringify(items)],
  ).then((r) => r.r);
const availability = async (pid) =>
  q("select * from public.catalog_availability(array[$1]) order by variant_id nulls first", [pid]);

// --- Disponibilidade comercial: 10 físico, 3 reservado, 2→7 bloqueado ---
await mkProduct("p-0037", 10, "Arroz Fase24");
await asAdmin();
const reservation = (
  await one(`select public.reserve_stock($1::jsonb, 'reserva-0037', 30) as r`, [
    JSON.stringify([{ product_id: "p-0037", quantity: 3 }]),
  ])
).r;
assert(reservation.ok === true, "reserva de 3 registrada", JSON.stringify(reservation));
await db.query("select public.set_stock_blocked('p-0037', null, 2, 'teste', 'bloq-0037')");
await asAnon();
let [avail] = await availability("p-0037");
eq(avail.available_qty, "5.000", "catálogo: disponível 10−3−2 = 5");
eq(avail.stock_state, "available", "catálogo: estado available com 5");
let search = await q(
  "select id, stock, available_qty, stock_state from public.search_products('arroz fase24', '{}','{}','{}','{}', null, null, false, true, '{}', 'relevance', 24, 0)",
);
search = search.filter((r) => r.id === "p-0037");
eq(search.length, 1, "busca disponíveis: produto com 5 aparece");
eq(search[0].stock, 5, "busca: stock exibível é o disponível (5), não o físico (10)");

await asAdmin();
await db.query("select public.set_stock_blocked('p-0037', null, 5, 'teste2', 'bloq-0037-b')");
await asAnon();
[avail] = await availability("p-0037");
eq(avail.available_qty, "0.000", "critério 10/3/7: disponível comercial = 0");
eq(avail.stock_state, "out_of_stock", "critério 10/3/7: esgotado em todas as telas");
eq(avail.is_available, false, "critério 10/3/7: is_available=false");
search = await q(
  "select id, stock, available_qty, stock_state from public.search_products('arroz fase24', '{}','{}','{}','{}', null, null, false, true, '{}', 'relevance', 24, 0)",
);
eq(search.filter((r) => r.id === "p-0037").length, 0, "busca filtro disponíveis exclui 10/3/7");
search = await q(
  "select id, stock, available_qty, stock_state from public.search_products('arroz fase24', '{}','{}','{}','{}', null, null, false, false, '{}', 'relevance', 24, 0)",
);
search = search.filter((r) => r.id === "p-0037");
eq(search[0].stock, 0, "busca sem filtro: stock=0 (não o físico 10)");
eq(search[0].stock_state, "out_of_stock", "busca sem filtro: estado esgotado");
const refused = await placeOrder("33333333-3333-4333-8333-333333333337", "11999990037", [
  { product_id: "p-0037", quantity: 1 },
]);
assert(refused.ok === false, "compra de 10/3/7 continua recusada no banco");

// Quebra completa só no admin.
await asAdmin();
const [breakdown] = await q(
  "select * from public.admin_availability(array['p-0037']) where variant_id is null",
);
eq(breakdown.physical_qty, "10.000", "admin: físico 10");
eq(breakdown.reserved_qty, "3.000", "admin: reservado 3");
eq(breakdown.blocked_qty, "7.000", "admin: bloqueado 7");
await asAnon();
await expectFail(
  "select * from public.admin_availability(array['p-0037'])",
  [],
  /forbidden/,
  "anon não lê a quebra físico/reservado/bloqueado",
);

// Variação com o mesmo cenário + produto agrega variações.
await mkProduct("p-var-0037", null, "Feijão Variação Fase24");
await db.query(
  `insert into public.product_variants (id, product_id, store_id, name, price, stock, status)
   values ('v-0037', 'p-var-0037', $1, 'Pacote 1kg', 10, 10, 'active')`,
  [store.id],
);
await asAdmin();
await db.query(`select public.reserve_stock($1::jsonb, 'reserva-var-0037', 30)`, [
  JSON.stringify([{ product_id: "p-var-0037", variant_id: "v-0037", quantity: 3 }]),
]);
await db.query(
  "select public.set_stock_blocked('p-var-0037', 'v-0037', 7, 'teste', 'bloq-var-0037')",
);
await asAnon();
const varAvail = await availability("p-var-0037");
eq(varAvail[0].available_qty, "0.000", "produto com variação 10/3/7 agrega disponível 0");
eq(varAvail[1].available_qty, "0.000", "variação 10/3/7 disponível 0");
eq(varAvail[1].stock_state, "out_of_stock", "variação esgotada");

// Desconhecido ≠ indisponível.
await mkProduct("p-unknown-0037", null, "Produto Desconhecido Fase24");
[avail] = await availability("p-unknown-0037");
eq(avail.available_qty, null, "desconhecido: available_qty NULL (não zero)");
eq(avail.stock_state, "unknown", "desconhecido: estado unknown");
eq(avail.is_available, true, "desconhecido: não é indisponível");
eq(avail.requires_confirmation, true, "desconhecido: exige confirmação");
search = await q(
  "select id, stock, stock_state from public.search_products('desconhecido fase24', '{}','{}','{}','{}', null, null, false, true, '{}', 'relevance', 24, 0)",
);
search = search.filter((r) => r.id === "p-unknown-0037");
eq(search.length, 1, "busca disponíveis mantém desconhecido");
eq(search[0].stock, null, "busca: desconhecido stock NULL");

// Invalidação de cache: saldo muda -> products.updated_at avança.
await db.exec("set session_replication_role = replica");
await db.query(
  "update public.products set updated_at = now() - interval '1 day' where id = 'p-0037'",
);
await db.exec("set session_replication_role = origin");
await asAdmin();
await db.query("select public.set_stock_blocked('p-0037', null, -1, 'libera', 'desbloq-0037')");
const touched = await one(
  "select updated_at > now() - interval '1 hour' as fresh from public.products where id = 'p-0037'",
);
eq(touched.fresh, true, "mudança de saldo toca updated_at (invalida cache)");
await db.query("select public.set_stock_blocked('p-0037', null, 1, 'volta', 'bloq-0037-c')");

// --- CSV transacional: sucesso com avisos + falha com rollback total ---
const csvRow = (id, extra = {}) => ({
  id,
  name: `Produto ${id}`,
  brand: "Marca",
  category_slug: category.slug,
  price: 12.5,
  old_price: null,
  unit: "un",
  emoji: "🛒",
  stock: 4,
  status: "active",
  slug: id,
  store_id: store.id,
  ...extra,
});
await asAdmin();
const importCsv = async (rows, ignored = [], warnings = []) =>
  (
    await one(
      "select public.import_products_csv($1::jsonb, $2::text[], $3::jsonb, 'teste.csv') as r",
      [JSON.stringify(rows), ignored, JSON.stringify(warnings)],
    )
  ).r;
let batch = await importCsv(
  [csvRow("csv-novo-0037"), csvRow("p-0037", { name: "Arroz Fase24 Editado", stock: 99 })],
  ["coluna_legada"],
  ["aviso da prévia"],
);
assert(batch.ok === true, "CSV lote válido importa", JSON.stringify(batch));
eq(batch.created, 1, "CSV: 1 criado");
eq(batch.updated, 1, "CSV: 1 atualizado");
assert(
  batch.warnings.join(" ").includes("coluna_legada"),
  "CSV: coluna ignorada vira aviso visível",
);
assert(
  batch.warnings.join(" ").includes("descartado"),
  "CSV: estoque de existente descartado com aviso",
);
eq(
  (await one("select stock from public.products where id = 'p-0037'")).stock,
  10,
  "CSV: saldo do existente intacto (99 descartado)",
);
eq(
  (await one("select name from public.products where id = 'p-0037'")).name,
  "Arroz Fase24 Editado",
  "CSV: cadastro do existente atualizado",
);
const historyOk = await one(
  "select status, created_count, updated_count, ignored_columns from public.product_import_batches where id = $1",
  [batch.batch_id],
);
eq(historyOk.status, "completed", "CSV: histórico do lote concluído");
eq(historyOk.ignored_columns[0], "coluna_legada", "CSV: histórico guarda colunas ignoradas");

batch = await importCsv([
  csvRow("csv-falha-0037"),
  csvRow("csv-invalido-0037", { category_slug: "departamento-inexistente" }),
  csvRow("p-0037", { name: "Não Deve Gravar" }),
]);
assert(batch.ok === false, "CSV lote com linha inválida falha inteiro", JSON.stringify(batch));
eq(
  (await one("select count(*)::int as n from public.products where id = 'csv-falha-0037'")).n,
  0,
  "CSV rollback: produto válido do lote falho NÃO permanece",
);
eq(
  (await one("select name from public.products where id = 'p-0037'")).name,
  "Arroz Fase24 Editado",
  "CSV rollback: atualização do lote falho revertida",
);
const historyFail = await one(
  "select status, errors from public.product_import_batches where id = $1",
  [batch.batch_id],
);
eq(historyFail.status, "failed", "CSV: histórico do lote falho permanece");
assert(historyFail.errors.length > 0, "CSV: erros do lote falho registrados");
await asAnon();
await expectFail(
  "select public.import_products_csv('[]'::jsonb)",
  [],
  /forbidden/,
  "anon não importa CSV",
);

// --- Pausa completa ---
await asAdmin();
const setState = async (state, extra = {}) =>
  (
    await one(
      `select public.set_store_operation_state($1::uuid, $2, $3, $4, $5::timestamptz,
         $6::timestamptz, $7::uuid, $8) as r`,
      [
        store.id,
        state,
        extra.reason ?? null,
        extra.message ?? null,
        extra.expected ?? null,
        extra.auto ?? null,
        extra.responsibleId ?? null,
        extra.responsibleName ?? null,
      ],
    )
  ).r;
let status = await setState("restricted", {
  reason: "Alto volume de entregas",
  message: "Entregas podem demorar mais hoje.",
  responsibleId: adminId,
  responsibleName: "Responsável Teste",
});
eq(status.state, "restricted", "pausa: estado restricted");
eq(status.accepts_orders, true, "restricted aceita pedidos (com aviso)");
const orderRestricted = await placeOrder("44444444-4444-4444-8444-444444444437", "11999990038", [
  { product_id: "csv-novo-0037", quantity: 1 },
]);
assert(
  orderRestricted.ok === true,
  "pedido em restricted é aceito",
  JSON.stringify(orderRestricted),
);

status = await setState("temporarily_closed", {
  reason: "Alto volume de entregas",
  message: "Estamos temporariamente sem receber novos pedidos. Previsão de retorno às 15h30.",
  expected: new Date(Date.now() + 3600_000).toISOString(),
  auto: new Date(Date.now() + 7200_000).toISOString(),
  responsibleId: adminId,
  responsibleName: "Responsável Teste",
});
eq(status.accepts_orders, false, "temporarily_closed bloqueia pedidos novos");
await expectFail(
  `select public.place_order('55555555-5555-4555-8555-555555555537'::uuid, null,
     'Cliente', '11999990039', '01001000', 'Rua Teste, 1', $1::date,
     'slot-0037', 'pix', null, $2::jsonb)`,
  [tomorrow, JSON.stringify([{ product_id: "csv-novo-0037", quantity: 1 }])],
  /orders_paused: Estamos temporariamente/,
  "pedido novo recusado com a mensagem pública",
);
const retry = await placeOrder("44444444-4444-4444-8444-444444444437", "11999990038", [
  { product_id: "csv-novo-0037", quantity: 1 },
]);
assert(retry.ok === true && retry.duplicate === true, "retry idempotente segue na pausa");
const histCount = async () =>
  (
    await one("select count(*)::int as n from public.store_operation_history where store_id = $1", [
      store.id,
    ])
  ).n;
const beforeRepeat = await histCount();
status = await setState("temporarily_closed", {
  reason: "Alto volume de entregas",
  message: "Estamos temporariamente sem receber novos pedidos. Previsão de retorno às 15h30.",
  expected: status.expected_return_at,
  auto: status.auto_reopen_at,
  responsibleId: adminId,
  responsibleName: "Responsável Teste",
});
eq(status.changed, false, "repetição idêntica da pausa não muda nada");
eq(await histCount(), beforeRepeat, "repetição idêntica não duplica histórico");

// Reabertura automática vencida: guard aceita antes do cron; cron materializa.
await db.query(
  "update public.stores set pause_auto_reopen_at = now() - interval '1 minute' where id = $1",
  [store.id],
);
status = (await one("select public.store_operation_status($1::uuid) as r", [store.id])).r;
eq(status.state, "open", "reabertura vencida: estado efetivo aberto");
eq(status.accepts_orders, true, "reabertura vencida: aceita pedidos");
const orderReopened = await placeOrder("66666666-6666-4666-8666-666666666637", "11999990040", [
  { product_id: "csv-novo-0037", quantity: 1 },
]);
assert(orderReopened.ok === true, "pedido após reabertura automática aceito");
eq(
  (await one("select public.reopen_expired_store_pauses() as n")).n,
  1,
  "cron materializa a reabertura vencida",
);
eq(
  (await one("select operation_state from public.stores where id = $1", [store.id]))
    .operation_state,
  "open",
  "estado gravado volta a open",
);
status = await setState("maintenance", {
  reason: "Manutenção programada",
  message: "Loja em manutenção. Voltamos em breve.",
});
eq(status.accepts_orders, false, "maintenance bloqueia pedidos novos");
status = await setState("open", { reason: "Manutenção concluída" });
eq(status.state, "open", "reabertura manual volta a open");
assert((await histCount()) >= 5, "histórico registra as transições da loja");

// --- Paginação administrativa ---
await asAdmin();
const pageRpc = async (fn, args) =>
  (await one(`select public.${fn}(${args.map((_, i) => `$${i + 1}`).join(",")}) as r`, args)).r;
let page = await pageRpc("admin_products_page", ["fase24", null, "active", null, "name", 2, 0]);
assert(page.total >= 3, "admin produtos: total real do filtro", JSON.stringify(page.total));
eq(page.rows.length, 2, "admin produtos: página respeita limit");
const page2 = await pageRpc("admin_products_page", ["fase24", null, "active", null, "name", 2, 2]);
assert(page.rows[0].id !== page2.rows[0].id, "admin produtos: páginas distintas e determinísticas");
page = await pageRpc("admin_products_page", ["", null, null, "out_of_stock", "stock_asc", 50, 0]);
assert(
  page.rows.some((r) => r.id === "p-0037" && Number(r.available_qty) === 0),
  "admin produtos: filtro esgotado comercial encontra 10/3/7",
);
assert(
  page.rows.every((r) => r.stock_state === "out_of_stock"),
  "admin produtos: filtro por estado comercial exato",
);
page = await pageRpc("admin_products_page", ["fase24", null, null, null, "price_desc", 50000, 0]);
eq(page.truncated, false, "export filtrado: conjunto inteiro sem truncar");
assert(page.rows.length === page.total, "export filtrado: linhas = total");
page = await pageRpc("admin_variants_page", [
  "pacote",
  null,
  "active",
  "out_of_stock",
  "name",
  50,
  0,
]);
eq(page.total, 1, "admin variações: busca+filtro encontram a variação esgotada");
eq(page.rows[0].product_name, "Feijão Variação Fase24", "admin variações: nome do produto junto");
page = await pageRpc("admin_orders_page", [
  "cliente teste",
  null,
  null,
  null,
  "created_desc",
  1,
  0,
]);
assert(page.total >= 2, "admin pedidos: busca em todo o conjunto com total real");
eq(page.rows.length, 1, "admin pedidos: página de 1 (sem teto de 300 disfarçado)");
await asAnon();
await expectFail(
  "select public.admin_products_page('', null, null, null, 'name', 10, 0)",
  [],
  /forbidden/,
  "anon não pagina o admin",
);

// --- Escala/semântica da disponibilidade set-based (Fase 30) ---
// Lote vencido ainda não bloqueado sai do disponível: 10 − (4−1) = 7.
await mkProduct("p-lote-0037", 10, "Leite Lote Fase24");
await db.query(
  `insert into public.stock_lots
     (product_id, variant_id, store_id, lot_code, qty, blocked_qty, expires_on, status)
   values ('p-lote-0037', null, $1, 'LOTE-VENCIDO', 4, 1, current_date - 1, 'active')`,
  [store.id],
);
await asAnon();
[avail] = await availability("p-lote-0037");
eq(avail.available_qty, "7.000", "lote vencido pendente: disponível 10−3 = 7");
await asAdmin();
const [loteBreakdown] = await q(
  "select * from public.admin_availability(array['p-lote-0037']) where variant_id is null",
);
eq(loteBreakdown.expired_pending_qty, "3.000", "admin: vencido pendente = qty−bloqueado do lote");

// Variações mistas: uma disponível + uma desconhecida agrega o
// disponível conhecido (não vira unknown nem soma inventada).
await mkProduct("p-mix-0037", null, "Suco Mix Fase24");
await db.query(
  `insert into public.product_variants (id, product_id, store_id, name, price, stock, status)
   values ('v-mix-a', 'p-mix-0037', $1, 'Caixa A', 10, 5, 'active'),
          ('v-mix-b', 'p-mix-0037', $1, 'Caixa B', 10, null, 'active')`,
  [store.id],
);
await asAnon();
const mixAvail = await availability("p-mix-0037");
eq(mixAvail[0].available_qty, "5.000", "mix variação: produto agrega disponível conhecido (5)");
eq(mixAvail[0].stock_state, "available", "mix variação: estado available");
eq(
  mixAvail.find((r) => r.variant_id === "v-mix-b").stock_state,
  "unknown",
  "mix variação: variação sem saldo continua unknown",
);

// Índice de busca materializado acompanha renomeação (trigger).
await mkProduct("p-sync-0037", 3, "Queijo Minas Fase24");
search = await q(
  "select id from public.search_products('queijo minas', '{}','{}','{}','{}', null, null, false, false, '{}', 'relevance', 24, 0)",
);
assert(
  search.some((r) => r.id === "p-sync-0037"),
  "busca materializada: nome inicial encontra",
);
await db.query(
  "update public.products set name = 'Presunto Cozido Fase24' where id = 'p-sync-0037'",
);
search = await q(
  "select id from public.search_products('presunto cozido', '{}','{}','{}','{}', null, null, false, false, '{}', 'relevance', 24, 0)",
);
assert(
  search.some((r) => r.id === "p-sync-0037"),
  "busca materializada: renomeado encontra pelo nome novo",
);
search = await q(
  "select id from public.search_products('queijo minas', '{}','{}','{}','{}', null, null, false, false, '{}', 'relevance', 24, 0)",
);
assert(
  !search.some((r) => r.id === "p-sync-0037"),
  "busca materializada: nome antigo não encontra mais",
);

// Paginação determinística com empate total (mesmo nome/preço/score):
// desempate por id, páginas sem repetição nem buraco.
for (const id of ["p-empate-a", "p-empate-b", "p-empate-c"])
  await mkProduct(id, 2, "Empatexyz Fase24");
await asAdmin();
const tie1 = await pageRpc("admin_products_page", [
  "empatexyz",
  null,
  "active",
  null,
  "price_asc",
  2,
  0,
]);
const tie2 = await pageRpc("admin_products_page", [
  "empatexyz",
  null,
  "active",
  null,
  "price_asc",
  2,
  2,
]);
eq(tie1.total, 3, "empate admin: total 3");
eq(
  [...tie1.rows, ...tie2.rows].map((r) => r.id).join(","),
  "p-empate-a,p-empate-b,p-empate-c",
  "empate admin: páginas em ordem de id, sem repetição",
);
await asAnon();
const tieSearch1 = await q(
  "select id, total_count from public.search_products('empatexyz', '{}','{}','{}','{}', null, null, false, false, '{}', 'relevance', 2, 0)",
);
const tieSearch2 = await q(
  "select id from public.search_products('empatexyz', '{}','{}','{}','{}', null, null, false, false, '{}', 'relevance', 2, 2)",
);
eq(tieSearch1[0].total_count, 3, "empate busca: total_count 3");
eq(
  [...tieSearch1, ...tieSearch2].map((r) => r.id).join(","),
  "p-empate-a,p-empate-b,p-empate-c",
  "empate busca: páginas em ordem de id, sem repetição",
);

// --- Demanda de busca / BI ---
await asAnon();
eq(
  (await one("select public.record_search_demand('produto que nao existe', 0, 0) as r")).r,
  true,
  "demanda: pesquisa sem resultado registrada",
);
eq(
  (await one("select public.record_search_demand('arroz fase24', 1, 0) as r")).r,
  true,
  "demanda: pesquisa só com indisponível registrada",
);
eq(
  (await one("select public.record_search_demand('cliente@exemplo.com', 0, 0) as r")).r,
  false,
  "demanda: PII recusada",
);
await asAdmin();
const demand = (await one("select public.bi_search_demand(null, null, 20) as r")).r;
assert(
  demand.zero_result_terms.some((t) => t.term === "produto que nao existe"),
  "BI: termo sem resultado aparece",
  JSON.stringify(demand.zero_result_terms),
);
assert(
  demand.unavailable_terms.some((t) => t.term === "arroz fase24"),
  "BI: termo só com indisponível aparece",
);
assert(
  demand.unavailable_products.some((p) => p.product_id === "p-0037"),
  "BI: produto esgotado pesquisado aparece",
  JSON.stringify(demand.unavailable_products),
);
assert(demand.totals.searches >= 2, "BI: totais do período reais");
assert("legacy_popular_terms" in demand, "BI: legado separado sem período/resultado");

await db.close();
console.log(`\nPGlite 0037: ${passed} verificações passaram`);
