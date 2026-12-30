#!/usr/bin/env node
/**
 * Fase 30 — bateria de homologação descartável/local (PGlite).
 *
 * Aplica a cadeia completa de migrations (0000–0038) num Postgres
 * descartável em memória (shim mínimo do Supabase, mesmo padrão dos
 * scripts 0036/0037/0038) e exercita os cenários da auditoria:
 * catálogo sintético 5k/10k/50k com tempos reais de consulta/paginação,
 * disputa pela última unidade, compras em sequência sem divergência,
 * cancelamento repetido, importação CSV com falha, retry idempotente
 * (queda de conexão), falha de pagamento sem recebimento, backup
 * sintético restaurável (dumpDataDir → nova instância) e matriz de
 * permissões de funcionários.
 *
 * Limites honestos: PGlite é conexão única — concorrência multi-conexão
 * real NÃO é provada aqui (só a semântica sequencial + locks presentes
 * nas funções); o job Postgres do CI é o lugar dessa prova. Backup aqui
 * é da cópia sintética descartável, nunca de produção. Android/iPhone/
 * desktop reais não são exercitados por este script.
 *
 * Uso: node scripts/test-fase30-homologacao.mjs
 * Saída: verificações + JSON de tempos no fim (amostra única nas
 * consultas de escala — busca ampla é o pior caso e repeti-la 3×
 * só alonga a bateria; tempos são do PGlite/WASM local, não de
 * produção).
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
const timings = {};
async function timed(label, fn, reps = 3) {
  const samples = [];
  let result;
  for (let i = 0; i < reps; i += 1) {
    const t0 = performance.now();
    result = await fn();
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  const median = samples[Math.floor(samples.length / 2)];
  timings[label] = {
    median_ms: Math.round(median * 10) / 10,
    samples_ms: samples.map((s) => Math.round(s * 10) / 10),
  };
  console.log(
    `tempo: ${label} mediana ${timings[label].median_ms}ms [${timings[label].samples_ms.join(", ")}]`,
  );
  return result;
}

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
const tMig = performance.now();
for (const f of files) await db.exec(fs.readFileSync(path.join(migrationsDir, f), "utf8"));
timings.migrations_all = { median_ms: Math.round(performance.now() - tMig), files: files.length };
console.log(
  `ok: cadeia completa aplicada (${files.length} migrations, ${timings.migrations_all.median_ms}ms)`,
);

const store = await one("select id, slug from public.stores where active");
assert(store, "loja única ativa existe");
const category = await one("select slug from public.categories order by slug limit 1");
await db.query(
  "update public.delivery_settings set min_order = 0, min_lead_minutes = 0, max_days_ahead = 30 where id",
);
await db.query(
  `insert into public.delivery_slots (id, label, start_hour, end_hour, capacity, weekdays, active)
   values ('slot-f30', 'Teste', 0, 23, 100000, array[0,1,2,3,4,5,6], true)
   on conflict (id) do update set active = true, capacity = 100000, weekdays = array[0,1,2,3,4,5,6]`,
);
const adminId = "f3000000-0000-4000-8000-000000000001";
await db.query("insert into auth.users (id, email) values ($1, 'admin-f30@teste.local')", [
  adminId,
]);
await db.query(
  "insert into public.user_roles (user_id, role) values ($1, 'admin') on conflict do nothing",
  [adminId],
);
const asUser = async (id) => {
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [id ?? ""]);
  await db.query("select set_config('request.jwt.claims', $1, false)", [
    id ? JSON.stringify({ sub: id, role: "authenticated" }) : "{}",
  ]);
};
const tomorrow = (await one("select (current_date + 1)::text as d")).d;
let phoneSeq = 0;
const placeOrder = (key, items) =>
  one(
    `select public.place_order($1::uuid, null, 'Cliente Fase30', $2,
       '01001000', 'Rua Teste, 1', $3::date, 'slot-f30', 'pix', null, $4::jsonb) as r`,
    [key, `1197777${String(++phoneSeq).padStart(4, "0")}`, tomorrow, JSON.stringify(items)],
  ).then((r) => r.r);
const key = (n) => `f3000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const mkProduct = (id, stock, name = `Produto ${id}`) =>
  db.query(
    `insert into public.products (id, name, brand, category_slug, price, unit, emoji, stock, active, status, slug, store_id)
     values ($1, $2, 'Marca', $3, 10, 'un', '🛒', $4, true, 'active', $1, $5)`,
    [id, name, category.slug, stock, store.id],
  );
const balanceOf = async (pid) =>
  (
    await one(
      "select physical_qty from public.inventory_balances where product_id = $1 and variant_id is null",
      [pid],
    )
  )?.physical_qty;

// --- Locks presentes nas funções críticas (evidência estrutural) ----------
for (const fn of ["place_order", "record_payment_event"]) {
  const def = (
    await one(
      "select pg_get_functiondef(oid) as d from pg_proc where pronamespace = 'public'::regnamespace and proname = $1 order by oid desc limit 1",
      [fn],
    )
  ).d.toLowerCase();
  assert(
    def.includes("for update") || def.includes("advisory"),
    `${fn}: usa lock (FOR UPDATE/advisory)`,
  );
}

// --- Última unidade: uma venda válida -------------------------------------
await mkProduct("f30-ultima", 1);
const first = await placeOrder(key(101), [{ product_id: "f30-ultima", quantity: 1 }]);
assert(first.ok === true, "última unidade: primeira compra ok", JSON.stringify(first));
const second = await placeOrder(key(102), [{ product_id: "f30-ultima", quantity: 1 }]);
assert(second.ok === false, "última unidade: segunda compra recusada", JSON.stringify(second));
eq(await balanceOf("f30-ultima"), "0.000", "última unidade: saldo 0, nunca negativo");
eq(
  (await one("select count(*)::int as n from public.order_items where product_id = 'f30-ultima'"))
    .n,
  1,
  "última unidade: exatamente 1 item vendido",
);

// --- Compras em sequência (simulação; multi-conexão fica p/ CI Postgres) --
await mkProduct("f30-disputa", 10);
let okCount = 0;
let refusedCount = 0;
for (let i = 0; i < 20; i += 1) {
  const r = await placeOrder(key(200 + i), [{ product_id: "f30-disputa", quantity: 1 }]);
  if (r.ok) okCount += 1;
  else refusedCount += 1;
}
eq(okCount, 10, "disputa sequencial 20 tentativas/estoque 10: 10 vendas");
eq(refusedCount, 10, "disputa sequencial: 10 recusas sem divergência");
eq(await balanceOf("f30-disputa"), "0.000", "disputa sequencial: saldo final 0");

// --- Cancelamento repetido: uma reposição ---------------------------------
await mkProduct("f30-cancel", 2);
const cancelSale = await placeOrder(key(301), [{ product_id: "f30-cancel", quantity: 2 }]);
assert(cancelSale.ok === true, "cancelamento: venda de 2 ok");
eq(await balanceOf("f30-cancel"), "0.000", "cancelamento: saldo 0 após venda");
for (let i = 0; i < 3; i += 1) {
  try {
    await db.query("update public.orders set status = 'cancelled' where id = $1", [cancelSale.id]);
  } catch {
    /* transição repetida pode ser recusada; importa não duplicar */
  }
}
eq(await balanceOf("f30-cancel"), "2.000", "cancelar 3x: uma única reposição (saldo 2)");

// --- Queda de conexão: retry idempotente sem pedido duplicado -------------
await mkProduct("f30-idem", 5);
const idemKey = key(401);
const attempt1 = await placeOrder(idemKey, [{ product_id: "f30-idem", quantity: 2 }]);
assert(attempt1.ok === true, "idempotência: primeira tentativa ok");
for (let i = 0; i < 3; i += 1) {
  const retry = await placeOrder(idemKey, [{ product_id: "f30-idem", quantity: 2 }]);
  assert(
    retry.ok === true && retry.id === attempt1.id,
    `idempotência: retry ${i + 1} devolve o mesmo pedido`,
  );
}
eq(
  (await one("select count(*)::int as n from public.orders where idempotency_key = $1", [idemKey]))
    .n,
  1,
  "idempotência: 1 pedido gravado após 4 tentativas",
);
eq(await balanceOf("f30-idem"), "3.000", "idempotência: estoque baixado uma vez (5→3)");

// --- Importação CSV com falha: estado consistente --------------------------
await asUser(adminId);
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
const importCsv = async (rows) =>
  (
    await one(
      "select public.import_products_csv($1::jsonb, $2::text[], $3::jsonb, 'fase30.csv') as r",
      [JSON.stringify(rows), [], "[]"],
    )
  ).r;
const badBatch = await importCsv([
  csvRow("f30-csv-ok"),
  csvRow("f30-csv-invalido", { category_slug: "departamento-inexistente-f30" }),
]);
assert(
  badBatch.ok === false,
  "importação com falha: lote recusado inteiro",
  JSON.stringify(badBatch),
);
eq(
  (
    await one(
      "select count(*)::int as n from public.products where id in ('f30-csv-ok','f30-csv-invalido')",
    )
  ).n,
  0,
  "importação com falha: nenhuma linha do lote permanece",
);
eq(
  (await one("select status from public.product_import_batches where id = $1", [badBatch.batch_id]))
    .status,
  "failed",
  "importação com falha: histórico do lote falho registrado",
);
await asUser(null);

// --- Falha de pagamento: sem recebimento indevido --------------------------
await mkProduct("f30-pay", 3);
const paySale = await placeOrder(key(501), [{ product_id: "f30-pay", quantity: 1 }]);
assert(paySale.ok === true, "pagamento: pedido criado (presencial/pendente)");
const orderRow = await one("select id, status, total from public.orders where id = $1", [
  paySale.id,
]);
const amountCents = Math.round(Number(orderRow.total) * 100);
const tx = await one(
  `insert into public.payment_transactions
     (order_id, store_id, method, channel, status, amount_cents, net_cents, provider, provider_charge_id, idempotency_key, sandbox)
   values ($1, $2, 'pix_online', 'online', 'pending', $3, $3, 'provedor-teste', 'charge-f30', 'f30-tx-0001', true)
   returning id`,
  [paySale.id, store.id, amountCents],
);
const hash = "a".repeat(64);
const failedEvent = (
  await one(
    "select public.record_payment_event('provedor-teste', 'evt-f30-failed', 'charge.failed', 'charge-f30', true, $1, '{}'::jsonb, 'failed', $2) as r",
    [hash, amountCents],
  )
).r;
assert(failedEvent.ok === true, "pagamento: evento failed processado", JSON.stringify(failedEvent));
let txRow = await one("select status, paid_at from public.payment_transactions where id = $1", [
  tx.id,
]);
eq(txRow.status, "failed", "pagamento falho: transação failed");
eq(txRow.paid_at, null, "pagamento falho: paid_at nulo (sem recebimento)");
const badSig = (
  await one(
    "select public.record_payment_event('provedor-teste', 'evt-f30-badsig', 'charge.paid', 'charge-f30', false, $1, '{}'::jsonb, 'paid', $2) as r",
    ["b".repeat(64), amountCents],
  )
).r;
assert(
  badSig.ok === false,
  "pagamento: paid com assinatura inválida recusado",
  JSON.stringify(badSig),
);
txRow = await one("select status, paid_at from public.payment_transactions where id = $1", [tx.id]);
eq(txRow.status, "failed", "pagamento: assinatura inválida não vira paid");
eq(
  (
    await one(
      "select count(*)::int as n from public.payment_transactions where order_id = $1 and status in ('authorized','paid','partially_refunded','refunded','disputed')",
      [paySale.id],
    )
  ).n,
  0,
  "pagamento: nenhuma captura registrada para o pedido",
);

// --- Permissões de funcionários (matriz no banco) --------------------------
const roles = [
  "proprietario",
  "administrador",
  "gerente",
  "estoquista",
  "separador",
  "financeiro",
  "atendimento",
  "entregador",
  "marketing",
];
const employeeByRole = {};
for (const [i, slug] of roles.entries()) {
  const uid = `f3000000-0000-4000-8000-${String(1000 + i).padStart(12, "0")}`;
  await db.query("insert into auth.users (id, email) values ($1, $2)", [
    uid,
    `${slug}-f30@teste.local`,
  ]);
  await db.query(
    `insert into public.employee_access (user_id, email, display_name, role_id, status)
     select $1, $2, $3, id, 'active' from public.rbac_roles where slug = $3`,
    [uid, `${slug}-f30@teste.local`, slug],
  );
  employeeByRole[slug] = uid;
}
const inactiveId = "f3000000-0000-4000-8000-000000001999";
await db.query("insert into auth.users (id, email) values ($1, 'inativo-f30@teste.local')", [
  inactiveId,
]);
await db.query(
  `insert into public.employee_access (user_id, email, display_name, role_id, status)
   select $1, 'inativo-f30@teste.local', 'inativo', id, 'inactive' from public.rbac_roles where slug = 'gerente'`,
  [inactiveId],
);
const hasPerm = async (uid, perm) =>
  (await one("select public.has_permission($1::uuid, $2) as v", [uid, perm])).v;
const matrixCounts = {};
for (const slug of roles) {
  matrixCounts[slug] = (
    await one(
      `select count(*)::int as n from public.rbac_role_permissions rp
     join public.rbac_roles r on r.id = rp.role_id where r.slug = $1`,
      [slug],
    )
  ).n;
}
const totalPerms = (await one("select count(*)::int as n from public.rbac_permissions")).n;
eq(
  matrixCounts.proprietario,
  totalPerms,
  `matriz: proprietario tem todo o catálogo (${totalPerms})`,
);
eq(
  matrixCounts.administrador,
  totalPerms - 2,
  "matriz: administrador = catálogo − employees.administer/delete",
);
assert(
  !(await hasPerm(employeeByRole.administrador, "employees.administer")),
  "matriz: administrador NÃO administra funcionários",
);
assert(
  await hasPerm(employeeByRole.proprietario, "employees.administer"),
  "matriz: proprietario administra funcionários",
);
assert(!(await hasPerm(employeeByRole.gerente, "costs.view")), "matriz: gerente sem costs.view");
assert(
  !(await hasPerm(employeeByRole.gerente, "payments.approve")),
  "matriz: gerente sem payments.approve",
);
assert(
  await hasPerm(employeeByRole.financeiro, "payments.approve"),
  "matriz: financeiro aprova pagamento",
);
assert(await hasPerm(employeeByRole.financeiro, "costs.view"), "matriz: financeiro vê custo");
assert(
  !(await hasPerm(employeeByRole.estoquista, "payments.view")),
  "matriz: estoquista sem payments.view",
);
assert(await hasPerm(employeeByRole.estoquista, "stock.view"), "matriz: estoquista vê estoque");
assert(await hasPerm(employeeByRole.separador, "orders.edit"), "matriz: separador edita separação");
assert(
  !(await hasPerm(employeeByRole.separador, "customers.view")),
  "matriz: separador sem customers.view",
);
assert(
  await hasPerm(employeeByRole.entregador, "deliveries.edit"),
  "matriz: entregador edita entregas",
);
assert(
  !(await hasPerm(employeeByRole.entregador, "orders.view")),
  "matriz: entregador sem orders.view (projeção mínima)",
);
assert(!(await hasPerm(employeeByRole.marketing, "costs.view")), "matriz: marketing sem custo");
assert(
  !(await hasPerm(employeeByRole.atendimento, "payments.approve")),
  "matriz: atendimento sem aprovação financeira",
);
assert(
  !(await hasPerm(inactiveId, "products.view")),
  "matriz: funcionário inativo não tem permissão alguma",
);
// Funcional: estoquista não importa CSV nem pausa a loja.
await asUser(employeeByRole.estoquista);
await expectFail(
  "select public.import_products_csv('[]'::jsonb)",
  [],
  /forbidden/,
  "funcional: estoquista não importa CSV",
);
await asUser(employeeByRole.gerente);
await expectFail(
  "select public.set_store_operation_state($1::uuid, 'maintenance', 'teste', 'msg')",
  [store.id],
  /forbidden/,
  "funcional: gerente (settings.view) não pausa a loja",
);
await asUser(null);
console.log(`matriz (contagens): ${JSON.stringify(matrixCounts)} total=${totalPerms}`);

// --- Backup sintético restaurável (cópia descartável, sem produção) -------
const marker = await one(
  "select count(*)::int as products, (select count(*)::int from public.orders) as orders from public.products",
);
const dump = await timed("backup_dump_sintetico", () => db.dumpDataDir("gzip"), 1);
const dumpBytes = dump.size ?? (await dump.arrayBuffer()).byteLength;
const restored = new PGlite({ extensions: { pg_trgm }, loadDataDir: dump });
await timed(
  "backup_restore_sintetico",
  async () => {
    await restored.waitReady;
  },
  1,
);
const restoredCounts = (
  await restored.query(
    "select count(*)::int as products, (select count(*)::int from public.orders) as orders from public.products",
  )
).rows[0];
eq(restoredCounts.products, marker.products, "backup sintético: produtos restaurados conferem");
eq(restoredCounts.orders, marker.orders, "backup sintético: pedidos restaurados conferem");
const restoredBalance = (
  await restored.query(
    "select physical_qty from public.inventory_balances where product_id = 'f30-idem' and variant_id is null",
  )
).rows[0];
eq(
  restoredBalance.physical_qty,
  "3.000",
  "backup sintético: saldo restaurado confere (f30-idem=3)",
);
console.log(
  `backup sintético: dump ${dumpBytes} bytes, produtos=${marker.products}, pedidos=${marker.orders}`,
);
await restored.close();

// Paginação administrativa + disponibilidade em catálogo pequeno
// (correção funcional; em escala, ver o bloco 5k/10k/50k abaixo).
await asUser(adminId);
const adminSmall = (
  await one("select public.admin_products_page('f30-', null, 'active', null, 'name', 24, 0) as r")
).r;
eq(adminSmall.total, 5, "admin (pequeno): total real dos produtos f30-");
eq(adminSmall.rows.length, 5, "admin (pequeno): página devolve os 5");
await asUser(null);
const availSmall = await q(
  "select product_id, stock_state from public.catalog_availability($1::text[])",
  [["f30-ultima", "f30-idem"]],
);
assert(availSmall.length >= 2, "disponibilidade (pequeno): linhas dos produtos pedidos");

// --- Catálogo sintético 5k/10k/50k: consultas e paginação ------------------
await db.query(
  "insert into public.categories (slug, name, emoji, sort_order, store_id) values ('fase30', 'Fase 30', '📦', 998, $1) on conflict (slug) do nothing",
  [store.id],
);
const insertBatch = (from, to) =>
  db.query(
    `insert into public.products (id, name, brand, category_slug, price, unit, emoji, stock, active, status, slug, store_id)
     select 'f30-' || g, 'Produto Sintetico Fase30 ' || g, 'Marca' || (g % 50), 'fase30',
            1 + (g % 200) / 10.0, 'un', '📦', 5, true, 'active', 'f30-' || g, $1
     from generate_series($2::int, $3::int) g`,
    [store.id, from, to],
  );
const searchPage = (offset) =>
  q(
    "select id, total_count from public.search_products('sintetico fase30', '{}','{}','{}','{}', null, null, false, true, '{}', 'relevance', 24, $1)",
    [offset],
  );
const adminPage = (args) =>
  one(
    `select public.admin_products_page(${args.map((_, i) => `$${i + 1}`).join(",")}) as r`,
    args,
  ).then((r) => r.r);
let inserted = 0;
for (const scale of [5000, 10000, 50000]) {
  console.log(`-- escala ${scale} --`);
  await timed(`insert_ate_${scale}`, () => insertBatch(inserted + 1, scale), 1);
  inserted = scale;
  await asUser(null);
  // Busca ampla (pior caso: casa com todo o catálogo sintético),
  // filtro "disponíveis" ligado — páginas 1/2/profunda em TODAS as
  // escalas. Antes da otimização da 0037 (disponibilidade
  // set-based + busca materializada + plano customizado), a
  // página 2 em 50 mil não concluiu em >7 min neste ambiente.
  const page1 = await timed(`search_pagina1_${scale}`, () => searchPage(0), 1);
  eq(page1.length, 24, `catálogo ${scale}: busca página 1 devolve 24`);
  eq(page1[0].total_count, scale, `catálogo ${scale}: busca total_count exato`);
  const page2 = await timed(`search_pagina2_${scale}`, () => searchPage(24), 1);
  eq(page2.length, 24, `catálogo ${scale}: busca página 2 devolve 24`);
  assert(
    page1.every((r) => !page2.some((s) => s.id === r.id)),
    `catálogo ${scale}: busca páginas 1/2 sem repetição`,
  );
  const deep = await timed(`search_pagina_profunda_${scale}`, () => searchPage(scale - 24), 1);
  eq(deep.length, 24, `catálogo ${scale}: busca página profunda devolve 24`);
  assert(
    deep.every((r) => !page1.some((s) => s.id === r.id)),
    `catálogo ${scale}: busca profunda sem repetir a página 1`,
  );
  const counts = await timed(
    `category_counts_${scale}`,
    async () => (await one("select public.catalog_category_counts($1::uuid) as c", [store.id])).c,
    1,
  );
  eq(counts.fase30, scale, `catálogo ${scale}: contagem agregada exata`);
  // Paginação administrativa em escala (antes: >8 min sem concluir
  // com 5 mil). Busca textual ampla + ordenação por nome, página 2,
  // e o caminho que exige disponibilidade do conjunto filtrado
  // (filtro de estado + ordenação por estoque).
  await asUser(adminId);
  const admin1 = await timed(
    `admin_products_page_${scale}`,
    () => adminPage(["f30-", null, "active", null, "name", 24, 0]),
    1,
  );
  eq(admin1.rows.length, 24, `catálogo ${scale}: admin página 1 devolve 24`);
  assert(admin1.total >= scale, `catálogo ${scale}: admin total real (${admin1.total})`);
  assert(
    admin1.rows.every((r) => r.stock_state && "available_qty" in r),
    `catálogo ${scale}: admin linhas com disponibilidade comercial`,
  );
  const admin2 = await timed(
    `admin_products_page_pagina2_${scale}`,
    () => adminPage(["f30-", null, "active", null, "name", 24, 24]),
    1,
  );
  assert(
    admin1.rows.every((r) => !admin2.rows.some((s) => s.id === r.id)),
    `catálogo ${scale}: admin páginas 1/2 sem repetição`,
  );
  const adminStock = await timed(
    `admin_products_page_estoque_${scale}`,
    () => adminPage(["f30-", null, "active", "available", "stock_asc", 24, 0]),
    1,
  );
  eq(adminStock.rows.length, 24, `catálogo ${scale}: admin filtro/ordenação de estoque devolve 24`);
  assert(
    adminStock.rows.every((r) => r.stock_state === "available"),
    `catálogo ${scale}: admin filtro de estado comercial exato`,
  );
  await asUser(null);
}

console.log(`\n${passed} verificações OK — Fase 30 (PGlite descartável).`);
console.log(`TEMPOS_JSON ${JSON.stringify(timings)}`);
await db.close();
