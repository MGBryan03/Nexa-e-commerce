#!/usr/bin/env node
/**
 * Fase 30 — concorrência multi-conexão real (PostgreSQL descartável).
 *
 * O PGlite local é conexão única e NÃO prova disputa simultânea; este
 * script é a prova que falta e roda no job Postgres do CI
 * (.github/workflows/ci.yml, service container descartável) ou em
 * qualquer Postgres descartável que o operador aponte explicitamente.
 *
 * Guardas: exige FASE30_DATABASE_URL e CONFIRM_DISPOSABLE=descartavel.
 * Sem isso, sai com código 2 sem tocar em banco nenhum. NUNCA aponte
 * para produção/Supabase real/NexaPDV: ele aplica o shim + todas as
 * migrations e grava pedidos sintéticos.
 *
 * Cenários: 20 compras simultâneas (pool de 20 conexões) disputando
 * estoque 10 → exatamente 10 vendas; 10 simultâneas pela última
 * unidade → exatamente 1 venda; saldo final 0, sem negativo.
 */
import postgres from "postgres";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const url = process.env.FASE30_DATABASE_URL;
if (!url || process.env.CONFIRM_DISPOSABLE !== "descartavel") {
  console.error(
    "Recusado: defina FASE30_DATABASE_URL (Postgres DESCARTÁVEL) e CONFIRM_DISPOSABLE=descartavel.",
  );
  process.exit(2);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migrationsDir = path.join(root, "drizzle", "migrations");
const sql = postgres(url, { max: 20, idle_timeout: 5, connect_timeout: 30 });

let passed = 0;
function assert(cond, label, extra = "") {
  if (!cond) throw new Error(`FALHOU: ${label} ${extra}`);
  passed += 1;
  console.log(`ok: ${label}`);
}

try {
  // Shim mínimo do Supabase (mesmo dos scripts PGlite).
  await sql.unsafe(`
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
  for (const f of files) {
    await sql.unsafe(fs.readFileSync(path.join(migrationsDir, f), "utf8"));
  }
  console.log(`ok: cadeia completa aplicada (${files.length} migrations)`);

  const [store] = await sql`select id from public.stores where active`;
  const [category] = await sql`select slug from public.categories order by slug limit 1`;
  await sql`update public.delivery_settings set min_order = 0, min_lead_minutes = 0, max_days_ahead = 30 where id`;
  await sql`
    insert into public.delivery_slots (id, label, start_hour, end_hour, capacity, weekdays, active)
    values ('slot-f30c', 'Teste', 0, 23, 100000, array[0,1,2,3,4,5,6], true)
    on conflict (id) do update set active = true, capacity = 100000, weekdays = array[0,1,2,3,4,5,6]`;
  const [{ d: tomorrow }] = await sql`select (current_date + 1)::text as d`;

  const mkProduct = (id, stock) =>
    sql`
      insert into public.products (id, name, brand, category_slug, price, unit, emoji, stock, active, status, slug, store_id)
      values (${id}, ${`Produto ${id}`}, 'Marca', ${category.slug}, 10, 'un', '🛒', ${stock}, true, 'active', ${id}, ${store.id})`;
  const key = (n) => `f30c0000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  let phoneSeq = 0;
  const buy = async (n, productId) => {
    const phone = `1196666${String(++phoneSeq).padStart(4, "0")}`;
    const items = JSON.stringify([{ product_id: productId, quantity: 1 }]);
    const [row] = await sql`
      select public.place_order(${key(n)}::uuid, null, 'Cliente Concorrencia', ${phone},
        '01001000', 'Rua Teste, 1', ${tomorrow}::date, 'slot-f30c', 'pix', null, ${items}::jsonb) as r`;
    return row.r;
  };

  // 20 simultâneas, estoque 10.
  await mkProduct("f30c-disputa", 10);
  const t0 = performance.now();
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) => buy(100 + i, "f30c-disputa")),
  );
  const elapsed = Math.round(performance.now() - t0);
  assert(
    results.filter((r) => r.ok).length === 10,
    `20 simultâneas/estoque 10: 10 vendas (${elapsed}ms)`,
  );
  assert(results.filter((r) => !r.ok).length === 10, "20 simultâneas: 10 recusas");
  const [bal1] = await sql`
    select physical_qty from public.inventory_balances
    where product_id = 'f30c-disputa' and variant_id is null`;
  assert(String(bal1.physical_qty) === "0.000", "disputa simultânea: saldo final 0");

  // 10 simultâneas pela última unidade.
  await mkProduct("f30c-ultima", 1);
  const last = await Promise.all(Array.from({ length: 10 }, (_, i) => buy(200 + i, "f30c-ultima")));
  assert(last.filter((r) => r.ok).length === 1, "última unidade simultânea: exatamente 1 venda");
  const [bal2] = await sql`
    select physical_qty from public.inventory_balances
    where product_id = 'f30c-ultima' and variant_id is null`;
  assert(String(bal2.physical_qty) === "0.000", "última unidade simultânea: saldo 0");

  console.log(`\n${passed} verificações OK — concorrência multi-conexão (descartável).`);
} finally {
  await sql.end({ timeout: 5 });
}
