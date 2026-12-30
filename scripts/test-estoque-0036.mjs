#!/usr/bin/env node
/**
 * Prova PGlite da cadeia de migrations até a 0036 (estoque único +
 * pausa da loja + contagem agregada), com shim mínimo do Supabase
 * (roles, auth, storage). Não toca nenhum banco real.
 *
 * Uso: node scripts/test-estoque-0036.mjs
 * Requer devDependency @electric-sql/pglite.
 *
 * Cenário central: estoque 10 → venda 2 → editar nome (aba antiga,
 * sem gravar stock) mantém 8 → update direto stock=10 é recusado →
 * cancelar 2x volta a 10 (sem duplicar). Mais: abertura de
 * produto/variação, reserva+bloqueio no disponível, pausa bloqueando
 * pedido novo (existente/retry ok), contagem >10k e backfill 0036
 * sem inventar saldo desconhecido.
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

// Shim Supabase mínimo (o que as migrations assumem do ambiente).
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
const file0036 = files.find((f) => f.startsWith("0036_"));
assert(file0036, "migration 0036 existe");
for (const f of files.filter((f) => f < file0036)) {
  await db.exec(fs.readFileSync(path.join(migrationsDir, f), "utf8"));
}
console.log(`ok: cadeia até 0035 aplicada (${files.length - 1} migrations)`);

// --- Seed mínimo + divergências p/ o backfill da 0036 -------------------
const store = await one("select id, slug from public.stores where active");
assert(store, "loja única ativa existe");
const category = await one("select slug from public.categories order by slug limit 1");
await db.query(
  `update public.delivery_settings
   set min_order = 0, min_lead_minutes = 0, max_days_ahead = 30 where id`,
);
await db.query(
  `insert into public.delivery_slots (id, label, start_hour, end_hour, capacity, weekdays, active)
   values ('slot-0036', 'Teste', 0, 23, 100, array[0,1,2,3,4,5,6], true)
   on conflict (id) do update set active = true, capacity = 100, weekdays = array[0,1,2,3,4,5,6]`,
);
const mkProduct = (id, stock, extra = "") =>
  db.query(
    `insert into public.products
       (id, name, brand, category_slug, price, unit, emoji, stock, active, status, slug, store_id)
     values ($1, $2, 'Marca', $3, 10, 'un', '🛒', $4, true, 'active', $1, $5) ${extra}`,
    [id, `Produto ${id}`, category.slug, stock, store.id],
  );

// A: saldo ausente (cache 7 é a única fonte) -> backfill cria 7.
await mkProduct("bf-ausente", 7);
await db.query("delete from public.inventory_balances where product_id = 'bf-ausente'");
// B: saldo desconhecido + cache controlado 9 -> backfill preenche 9.
await mkProduct("bf-desconhecido", 9);
await db.query(
  "update public.inventory_balances set physical_qty = null where product_id = 'bf-desconhecido'",
);
// C: tracking unknown + cache 4 não confiável -> NÃO inventa físico.
await mkProduct("bf-unknown", 4);
await db.query("update public.products set stock_tracking = 'unknown' where id = 'bf-unknown'");
await db.query(
  "update public.inventory_balances set physical_qty = null where product_id = 'bf-unknown'",
);
// D: saldo conhecido 10, cache divergente 3 -> saldo manda, cache volta a 10.
await mkProduct("bf-divergente", 10);
await db.exec("set session_replication_role = replica");
await db.query("update public.products set stock = 3 where id = 'bf-divergente'");
await db.exec("set session_replication_role = origin");

await db.exec(fs.readFileSync(path.join(migrationsDir, file0036), "utf8"));
console.log("ok: migration 0036 aplicada");
// Idempotência: reaplicar não falha nem movimenta de novo.
await db.exec(fs.readFileSync(path.join(migrationsDir, file0036), "utf8"));
console.log("ok: migration 0036 reaplicada (idempotente)");

const balanceOf = async (pid, vid = null) =>
  one(
    `select physical_qty, reserved_qty, blocked_qty from public.inventory_balances
     where product_id = $1 and coalesce(variant_id,'') = coalesce($2,'')`,
    [pid, vid],
  );
const cacheOf = async (pid) =>
  (await one("select stock, name from public.products where id = $1", [pid])).stock;

eq(
  (await balanceOf("bf-ausente")).physical_qty,
  "7.000",
  "backfill: saldo ausente criado do cache",
);
eq(
  (await balanceOf("bf-desconhecido")).physical_qty,
  "9.000",
  "backfill: desconhecido controlado preenchido do cache",
);
eq((await balanceOf("bf-unknown")).physical_qty, null, "backfill: unknown não inventa físico");
eq((await balanceOf("bf-divergente")).physical_qty, "10.000", "backfill: saldo conhecido intacto");
eq(await cacheOf("bf-divergente"), 10, "backfill: cache ressincronizado do saldo");

// --- Estoque inicial + abertura -----------------------------------------
await mkProduct("p-0036", 10);
eq((await balanceOf("p-0036")).physical_qty, "10.000", "produto novo: saldo inicial 10");
const opening = await one(
  `select qty_delta, movement_type from public.stock_movements
   where idempotency_key = 'opening:product:p-0036'`,
);
assert(opening && opening.movement_type === "entry", "produto novo: movimento de abertura");
eq(opening.qty_delta, "10.000", "abertura: qty_delta = estoque inicial");

await db.query(
  `insert into public.product_variants
     (id, product_id, store_id, name, price, stock, status)
   values ('v-0036', 'p-0036', $1, 'Variação teste', 10, 5, 'active')`,
  [store.id],
);
eq((await balanceOf("p-0036", "v-0036")).physical_qty, "5.000", "variação nova: saldo inicial 5");
assert(
  await one(
    "select 1 as x from public.stock_movements where idempotency_key = 'opening:variant:v-0036'",
  ),
  "variação nova: movimento de abertura",
);
await expectFail(
  "update public.product_variants set stock = 99 where id = 'v-0036'",
  [],
  /stock_direct_update_forbidden/,
  "guard: update direto de stock da variação recusado",
);

// --- Cenário 10 -> venda 2 -> editar nome -> 8 -> cancelar 2x -> 10 -----
const tomorrow = (await one("select (current_date + 1)::text as d")).d;
const placeOrder = (key, phone, items) =>
  one(
    `select public.place_order($1::uuid, null, 'Cliente Teste', $2,
       '01001000', 'Rua Teste, 1', $3::date, 'slot-0036', 'pix', null, $4::jsonb) as r`,
    [key, phone, tomorrow, JSON.stringify(items)],
  ).then((r) => r.r);

const saleKey = "11111111-1111-4111-8111-111111111111";
const sale = await placeOrder(saleKey, "11999990001", [{ product_id: "p-0036", quantity: 2 }]);
assert(sale.ok === true, "venda de 2 registrada", JSON.stringify(sale));
eq((await balanceOf("p-0036")).physical_qty, "8.000", "após venda: saldo 8");
eq(await cacheOf("p-0036"), 8, "após venda: cache 8");

// Aba antiga editando o nome: app não grava stock; saldo fica 8.
await db.query("update public.products set name = 'Produto renomeado' where id = 'p-0036'");
eq((await balanceOf("p-0036")).physical_qty, "8.000", "editar nome mantém saldo 8");
eq(await cacheOf("p-0036"), 8, "editar nome mantém cache 8");
// Se a aba antiga tentasse gravar o stock velho (10), o guard recusa.
await expectFail(
  "update public.products set name = 'X', stock = 10 where id = 'p-0036'",
  [],
  /stock_direct_update_forbidden/,
  "guard: aba antiga com stock velho recusada",
);
eq(await cacheOf("p-0036"), 8, "guard: cache continua 8 após recusa");

const orderId = sale.id;
await db.query("update public.orders set status = 'cancelled' where id = $1", [orderId]);
eq((await balanceOf("p-0036")).physical_qty, "10.000", "cancelar devolve: saldo 10");
try {
  await db.query("update public.orders set status = 'cancelled' where id = $1", [orderId]);
} catch {
  /* transição repetida pode ser recusada; o que importa é não duplicar */
}
eq((await balanceOf("p-0036")).physical_qty, "10.000", "cancelar 2x não duplica: saldo 10");
eq(await cacheOf("p-0036"), 10, "cancelar 2x: cache 10");

// --- Reserva + bloqueio no disponível ------------------------------------
await mkProduct("p-reserva", 10);
const adminId = "22222222-2222-4222-8222-222222222222";
await db.query("insert into auth.users (id, email) values ($1, 'admin@teste.local')", [adminId]);
await db.query(
  "insert into public.user_roles (user_id, role) values ($1, 'admin') on conflict do nothing",
  [adminId],
);
await db.query("select set_config('request.jwt.claim.sub', $1, false)", [adminId]);
const reservation = (
  await one(`select public.reserve_stock($1::jsonb, 'reserva-0036', 30) as r`, [
    JSON.stringify([{ product_id: "p-reserva", quantity: 3 }]),
  ])
).r;
assert(reservation.ok === true, "reserva de 3 registrada", JSON.stringify(reservation));
await db.query(
  "select public.set_stock_blocked('p-reserva', null, 2, 'teste bloqueio', 'bloq-0036')",
);
const avail = (await one("select public.stock_available('p-reserva') as a")).a;
eq(avail, "5.000", "disponível = 10 − 3 reservado − 2 bloqueado = 5");
const tooMany = await placeOrder("33333333-3333-4333-8333-333333333333", "11999990002", [
  { product_id: "p-reserva", quantity: 6 },
]);
assert(
  tooMany.ok === false && JSON.stringify(tooMany.problems).includes("out_of_stock"),
  "venda acima do disponível recusada",
  JSON.stringify(tooMany),
);
await db.query("select public.release_stock_reservation($1::uuid, 'fim do teste')", [
  reservation.reservation_id,
]);
await db.query(
  "select public.set_stock_blocked('p-reserva', null, -2, 'desbloqueio', 'desbloq-0036')",
);
eq(
  (await one("select public.stock_available('p-reserva') as a")).a,
  "10.000",
  "liberar reserva+bloqueio devolve disponível 10",
);
await db.query("select set_config('request.jwt.claim.sub', '', false)");

// --- Pausa da loja ---------------------------------------------------------
await db.query(
  "update public.stores set orders_paused = true, orders_paused_message = 'Voltamos já' where id = $1",
  [store.id],
);
await expectFail(
  `select public.place_order('44444444-4444-4444-8444-444444444444'::uuid, null,
     'Cliente', '11999990003', '01001000', 'Rua Teste, 1', $1::date,
     'slot-0036', 'pix', null, $2::jsonb)`,
  [tomorrow, JSON.stringify([{ product_id: "p-0036", quantity: 1 }])],
  /orders_paused: Voltamos já/,
  "pausa: pedido novo recusado com a mensagem da loja",
);
eq((await balanceOf("p-0036")).physical_qty, "10.000", "pausa: saldo intacto após recusa");
const retry = await placeOrder(saleKey, "11999990001", [{ product_id: "p-0036", quantity: 2 }]);
assert(retry.ok === true && retry.duplicate === true, "pausa: retry idempotente do existente ok");
await db.query("update public.orders set notes = 'existente segue' where id = $1", [orderId]);
assert(true, "pausa: pedido existente continua editável");
await db.query("update public.stores set orders_paused = false where id = $1", [store.id]);
const afterPause = await placeOrder("55555555-5555-4555-8555-555555555555", "11999990004", [
  { product_id: "p-0036", quantity: 1 },
]);
assert(afterPause.ok === true, "despausar volta a vender", JSON.stringify(afterPause));

// --- Contagem agregada acima de 10k ---------------------------------------
await db.query(
  "insert into public.categories (slug, name, emoji, sort_order, store_id) values ('massa-0036', 'Massa', '📦', 999, $1) on conflict (slug) do nothing",
  [store.id],
);
await db.query(
  `insert into public.products
     (id, name, brand, category_slug, price, unit, emoji, stock, active, status, slug, store_id)
   select 'massa-' || g, 'Produto massa ' || g, 'Marca', 'massa-0036', 1, 'un', '📦',
          null, true, 'active', 'massa-' || g, $1
   from generate_series(1, 10005) g`,
  [store.id],
);
const counts = (await one("select public.catalog_category_counts($1::uuid) as c", [store.id])).c;
eq(counts["massa-0036"], 10005, "contagem agregada SQL correta acima de 10k");

await db.close();
console.log(`\nPGlite 0036: ${passed} verificações passaram`);
