#!/usr/bin/env node
/**
 * Prova PGlite descartável da cadeia até a 0038 (Fases 26–29):
 * preferências/metas do painel por usuário, editor visual versionado
 * (rascunho não vaza, agendada só vence no horário, restaurar publica
 * cópia) e histórico de preços por trigger. Não toca banco real.
 *
 * Uso: node scripts/test-fases26-29-0038.mjs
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
const file0038 = files.find((f) => f.startsWith("0038_"));
assert(file0038, "migration 0038 existe");
for (const f of files) {
  await db.exec(fs.readFileSync(path.join(migrationsDir, f), "utf8"));
}
console.log(`ok: cadeia completa aplicada (${files.length} migrations)`);
await db.exec(fs.readFileSync(path.join(migrationsDir, file0038), "utf8"));
console.log("ok: migration 0038 reaplicada (idempotente)");

const adminId = "33333333-3333-4333-8333-333333333333";
const otherId = "44444444-4444-4444-8444-444444444444";
await db.query(
  "insert into auth.users (id, email) values ($1, 'admin@teste.local'), ($2, 'outro@teste.local')",
  [adminId, otherId],
);
await db.query(
  "insert into public.user_roles (user_id, role) values ($1, 'admin') on conflict do nothing",
  [adminId],
);
const asUser = async (id) => {
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [id]);
  await db.query("select set_config('request.jwt.claims', $1, false)", [
    JSON.stringify({ sub: id, role: "authenticated" }),
  ]);
};
const asAnon = async () => {
  await db.query("select set_config('request.jwt.claim.sub', '', false)");
  await db.query("select set_config('request.jwt.claims', '{}', false)");
};

// --- Fase 26: preferências/metas por usuário ---
await asUser(adminId);
let prefs = (await one("select public.get_dashboard_preferences() as r")).r;
eq(prefs.persisted, false, "sem preferência salva: persisted=false (nada inventado)");
prefs = (
  await one(
    "select public.save_dashboard_preferences($1::jsonb, $2::jsonb, 150000, 3000000) as r",
    [JSON.stringify(["no_photo", "revenue"]), JSON.stringify(["orders"])],
  )
).r;
eq(prefs.persisted, true, "preferência salva persiste");
eq(prefs.daily_goal_cents, 150000, "meta do dia em centavos");
eq(JSON.stringify(prefs.order), JSON.stringify(["no_photo", "revenue"]), "ordem salva");
await expectFail(
  "select public.save_dashboard_preferences('[]'::jsonb, '[]'::jsonb, -1, null)",
  [],
  /meta deve ser positiva/,
  "meta negativa recusada",
);
await asUser(otherId);
await expectFail(
  "select public.get_dashboard_preferences()",
  [],
  /forbidden/,
  "usuário sem permissão não lê preferências do painel",
);

// --- Fase 27: editor versionado ---
await asAnon();
let published = (await one("select public.storefront_published_config() as r")).r;
eq(published, null, "sem versão: vitrine usa padrão Matos (null)");

await asUser(adminId);
const cfgA = JSON.stringify({ announcement: "Campanha A", colors: { primary: "#e00202" } });
const draft = (
  await one("select public.storefront_editor_save($1::jsonb, 'draft', null, 'rascunho A') as r", [
    cfgA,
  ])
).r;
eq(draft.version, 1, "rascunho vira versão 1");
await asAnon();
published = (await one("select public.storefront_published_config() as r")).r;
eq(published, null, "rascunho não vaza para a vitrine");

await asUser(adminId);
const pub = (
  await one(
    "select public.storefront_editor_save($1::jsonb, 'published', null, 'publica A') as r",
    [cfgA],
  )
).r;
eq(pub.version, 2, "publicação vira versão 2");
await asAnon();
published = (await one("select public.storefront_published_config() as r")).r;
eq(published.version, 2, "vitrine lê a versão publicada");
eq(published.config.announcement, "Campanha A", "config publicada é a salva");

await asUser(adminId);
const future = new Date(Date.now() + 3600_000).toISOString();
const cfgB = JSON.stringify({ announcement: "Campanha B" });
const scheduled = (
  await one(
    "select public.storefront_editor_save($1::jsonb, 'scheduled', $2::timestamptz, 'agenda B') as r",
    [cfgB, future],
  )
).r;
eq(scheduled.status, "scheduled", "agendamento salvo");
await asAnon();
published = (await one("select public.storefront_published_config() as r")).r;
eq(published.version, 2, "agendada futura não entra antes do horário");

await asUser(adminId);
await expectFail(
  "select public.storefront_editor_save($1::jsonb, 'scheduled', now() - interval '1 hour')",
  [cfgB],
  /agendamento precisa ser no futuro/,
  "agendamento no passado recusado",
);
// Simula o horário chegando: publish_at vencido passa a vigorar.
await db.query(
  "update public.storefront_editor_versions set published_at = now() - interval '2 minutes' where id = $1",
  [pub.id],
);
await db.query(
  "update public.storefront_editor_versions set publish_at = now() - interval '1 minute' where id = $1",
  [scheduled.id],
);
await asAnon();
published = (await one("select public.storefront_published_config() as r")).r;
eq(published.config.announcement, "Campanha B", "agendada vencida vira vigente");

// Restaurar a v2 publica cópia como versão nova (histórico intacto).
await asUser(adminId);
const restored = (await one("select public.storefront_editor_restore($1::uuid) as r", [pub.id])).r;
assert(restored.version > scheduled.version, "restaurar cria versão nova");
eq(restored.status, "published", "restaurada nasce publicada");
await asAnon();
published = (await one("select public.storefront_published_config() as r")).r;
eq(published.config.announcement, "Campanha A", "vitrine volta à configuração restaurada");
await asUser(adminId);
const list = (await one("select public.storefront_editor_list() as r")).r;
assert(list.length >= 4, "histórico mantém todas as versões", `(${list.length})`);
await asUser(otherId);
await expectFail(
  "select public.storefront_editor_save('{}'::jsonb, 'published')",
  [],
  /forbidden/,
  "sem settings.edit não publica",
);

// --- Fase 28: histórico de preços ---
await asUser(adminId);
const category = await one("select slug from public.categories order by slug limit 1");
const store = await one("select id from public.stores where active");
await db.query(
  `insert into public.products
     (id, name, brand, category_slug, price, unit, emoji, stock, active, status, slug, store_id)
   values ('p-0038', 'Produto 0038', 'Marca', $1, 10, 'un', '🛒', 5, true, 'active', 'p-0038', $2)`,
  [category.slug, store.id],
);
await db.query("update public.products set price = 12.50 where id = 'p-0038'");
await db.query("update public.products set name = 'Produto 0038 v2' where id = 'p-0038'");
let history = (await one("select public.product_price_history_list('p-0038') as r")).r;
eq(history.length, 1, "só mudança de preço entra no histórico");
eq(history[0].old_price_cents, 1000, "preço antigo em centavos");
eq(history[0].new_price_cents, 1250, "preço novo em centavos");
await asUser(otherId);
await expectFail(
  "select public.product_price_history_list('p-0038')",
  [],
  /forbidden/,
  "histórico de preços exige products.view",
);

console.log(`\n${passed} verificações OK — 0038 provada em PGlite descartável.`);
await db.close();
