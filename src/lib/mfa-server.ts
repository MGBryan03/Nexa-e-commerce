import { aalDecision, decodeJwtClaimsLite, mfaEnforcementMode } from "@/lib/mfa-core";
import { redactForLog } from "@/lib/security-core";

/**
 * AAL2 no servidor (flag `MFA_ENFORCEMENT=off|report|enforce`, padrão
 * `report`). Integrado em `assertPermission` (rbac-server) e
 * `assertPlatformAdmin` (saas.functions) sem editar arquivos gerados do
 * Lovable (auth-middleware/client/cron-auth ficam intactos).
 *
 * - off: não avalia.
 * - report: só log redigido quando a sessão não está em aal2; nunca trava
 *   as contas atuais (0 fatores MFA verificados no inventário).
 * - enforce: recusa aal != aal2 (inclui aal ausente/desconhecido).
 *
 * O `aal` vem do JWT do header Authorization, que o middleware
 * `requireSupabaseAuth` já verificou (assinatura + sub) antes do handler;
 * aqui só lemos o claim e conferimos sub/expiração. Sem header (teste
 * unitário, chamada interna) o aal é desconhecido: report registra,
 * enforce recusa — fail-closed só no modo enforce explicitamente ligado.
 */
export async function assertAal2(
  userId: string,
  context: string,
  options?: { authorization?: string | null; env?: Record<string, string | undefined> },
): Promise<void> {
  const env = options?.env ?? (typeof process !== "undefined" ? process.env : {});
  const mode = mfaEnforcementMode(env["MFA_ENFORCEMENT"]);
  if (mode === "off") return;

  let authorization = options?.authorization ?? null;
  if (authorization === null && !options) {
    try {
      const { getRequestHeader } = await import("@tanstack/react-start/server");
      authorization = getRequestHeader("authorization") ?? null;
    } catch {
      authorization = null;
    }
  }
  const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : null;
  const claims = token ? decodeJwtClaimsLite(token) : null;
  const nowSeconds = Math.floor(Date.now() / 1000);
  const valid =
    !!claims && claims.sub === userId && (claims.exp == null || claims.exp > nowSeconds);
  const aal = valid ? claims.aal : null;
  const decision = aalDecision(mode, aal);
  if (decision === "allow") return;
  if (decision === "report") {
    console.warn("[mfa] aal2 report", redactForLog({ context, aal: aal ?? "desconhecido", mode }));
    return;
  }
  throw new Error(
    "Confirme o código do autenticador (MFA) para continuar: esta ação exige sessão AAL2.",
  );
}
