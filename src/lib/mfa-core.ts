import { passwordProblem } from "@/lib/security-core";

/**
 * MFA/AAL2 — núcleo puro (sem rede/DOM).
 * Regra: só exige desafio quem já tem fator verificado (nextLevel aal2) e
 * ainda está em aal1. Conta sem MFA (estado atual: 0 fatores verificados)
 * nunca é travada por esta camada; o enforcement no servidor nasce em
 * `report` (ver mfa-server.ts) e a migration 0035 em `report` também.
 */
export type AalLevel = "aal1" | "aal2" | string | null | undefined;

export function needsMfaChallenge(levels: {
  currentLevel: AalLevel;
  nextLevel: AalLevel;
}): boolean {
  return levels.nextLevel === "aal2" && levels.currentLevel !== "aal2";
}

export type MfaEnforcementMode = "off" | "report" | "enforce";

/** Padrão `report`: observa sem travar; valor desconhecido também é report. */
export function mfaEnforcementMode(raw: string | null | undefined): MfaEnforcementMode {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "off" || v === "enforce" ? v : "report";
}

export type AalDecision = "allow" | "report" | "deny";

export function aalDecision(mode: MfaEnforcementMode, aal: AalLevel): AalDecision {
  if (mode === "off" || aal === "aal2") return "allow";
  return mode === "enforce" ? "deny" : "report";
}

/** Nome amigável único entre os fatores existentes (Supabase recusa duplicado). */
export function uniqueFriendlyName(
  existing: readonly (string | null | undefined)[],
  base = "Mercado Matos",
): string {
  const taken = new Set(existing.map((n) => (n ?? "").trim().toLowerCase()).filter(Boolean));
  if (!taken.has(base.toLowerCase())) return base;
  for (let i = 2; i < 100; i++) {
    const candidate = `${base} ${i}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${base} ${Date.now()}`;
}

/** Erro de MFA em português, sem vazar detalhe interno do provedor. */
export function friendlyMfaError(error: unknown): string {
  const message = (
    error && typeof error === "object" && "message" in error
      ? String((error as { message?: unknown }).message ?? "")
      : String(error ?? "")
  ).toLowerCase();
  if (message.includes("already exists") || message.includes("friendly name"))
    return "Já existe um autenticador com esse nome nesta conta. Remova o antigo ou tente de novo.";
  if (message.includes("invalid") && (message.includes("code") || message.includes("totp")))
    return "Código não aceito. Confira o aplicativo autenticador e tente de novo.";
  if (message.includes("expired")) return "O código expirou. Gere um novo no autenticador.";
  if (message.includes("rate") || message.includes("too many"))
    return "Muitas tentativas. Aguarde um instante e tente de novo.";
  if (message.includes("aal2") || message.includes("assurance"))
    return "Confirme o código do autenticador (MFA) para continuar.";
  return "Não foi possível concluir a verificação MFA. Tente novamente.";
}

export function passwordChangeProblem(input: {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}): string | null {
  if (!input.currentPassword) return "Informe a senha atual.";
  const policy = passwordProblem(input.newPassword);
  if (policy) return policy;
  if (input.newPassword === input.currentPassword)
    return "A nova senha deve ser diferente da senha atual.";
  if (input.newPassword !== input.confirmPassword)
    return "A confirmação não confere com a nova senha.";
  return null;
}

export interface JwtClaimsLite {
  sub: string | null;
  aal: string | null;
  exp: number | null;
}

/**
 * Lê claims do payload do JWT SEM verificar assinatura. Só pode ser usado
 * depois que o middleware de autenticação já verificou o token (é o caso
 * de assertPermission/assertPlatformAdmin: requireSupabaseAuth roda antes
 * do handler). Nunca usar como prova de identidade isolada.
 */
export function decodeJwtClaimsLite(token: string): JwtClaimsLite | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const json =
      typeof atob === "function" ? atob(padded) : Buffer.from(padded, "base64").toString("utf8");
    const payload = JSON.parse(json) as Record<string, unknown>;
    return {
      sub: typeof payload["sub"] === "string" ? payload["sub"] : null,
      aal: typeof payload["aal"] === "string" ? payload["aal"] : null,
      exp: typeof payload["exp"] === "number" ? payload["exp"] : null,
    };
  } catch {
    return null;
  }
}
