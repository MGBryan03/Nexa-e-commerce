/**
 * Cron externo de recorrência: POST /api/cron/recorrencia.
 * Autenticação pelo `cron-auth` existente (LOVABLE_CRON_SECRET; sem secret
 * = 500, token errado/ausente = 401 — comportamento do arquivo gerado,
 * não editado). Chama `process_due_subscriptions` via service_role:
 * gera propostas vencidas, nunca pedido/cobrança. Resposta só contagens,
 * sem PII. O agendador externo NÃO está configurado (pg_cron ausente no
 * inventário): nada roda sozinho até alguém apontar um scheduler com o
 * secret para este endpoint — ver docs/FASE32 e MANUTENCAO-E-OPERACAO.
 */
export interface CronRecorrenciaDeps {
  authenticate: (request: Request) => Promise<Response | null>;
  runDueSubscriptions: () => Promise<{ data: unknown; error: unknown }>;
}

const COUNT_KEYS = ["processed", "created", "notified", "expired"] as const;

export function recurrenceCounts(data: unknown): Record<string, number | boolean> {
  const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null;
  const out: Record<string, number | boolean> = { ok: true };
  if (row && row["disabled"] === true) out["disabled"] = true;
  for (const key of COUNT_KEYS) {
    const value = row?.[key];
    out[key] = typeof value === "number" && Number.isFinite(value) ? value : 0;
  }
  return out;
}

export async function handleCronRecorrencia(
  request: Request,
  deps: CronRecorrenciaDeps,
): Promise<Response> {
  const json = (body: unknown, status: number) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  const authFailure = await deps.authenticate(request);
  if (authFailure) return authFailure;
  try {
    const { data, error } = await deps.runDueSubscriptions();
    if (error) return json({ ok: false, error: "scheduler_failed" }, 502);
    return json(recurrenceCounts(data), 200);
  } catch {
    return json({ ok: false, error: "scheduler_failed" }, 502);
  }
}
