// Fase 38 — regras puras de segurança (testáveis sem rede).
export const MIN_PASSWORD_LENGTH = 10;

export function passwordProblem(password: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH)
    return `A senha deve ter pelo menos ${MIN_PASSWORD_LENGTH} caracteres.`;
  if (!/[a-zA-Z]/.test(password) || !/\d/.test(password))
    return "A senha deve combinar letras e números.";
  return null;
}

/** Headers aplicados a toda resposta do servidor (HTML, API, assets). */
export function securityHeaders(isHttps: boolean): Record<string, string> {
  const h: Record<string, string> = {
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "strict-origin-when-cross-origin",
    "permissions-policy":
      "camera=(self), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-site",
    // CSP: scripts só da própria origem (+ inline do tema/SSR do TanStack,
    // sem eval); imagens https/data/blob (fotos da loja); conexão só origem
    // e Supabase; frame nenhum; form só origem.
    "content-security-policy": [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' https: data: blob:",
      "font-src 'self' data:",
      "connect-src 'self' https://*.supabase.co wss://*.supabase.co",
      "frame-src 'none'",
      "frame-ancestors 'none'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "worker-src 'self'",
      "manifest-src 'self'",
    ].join("; "),
  };
  if (isHttps) h["strict-transport-security"] = "max-age=31536000; includeSubDomains";
  return h;
}

export function withSecurityHeaders(response: Response, requestUrl: string): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(securityHeaders(requestUrl.startsWith("https://"))))
    if (!headers.has(k)) headers.set(k, v);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

const SENSITIVE_KEY =
  /(password|senha|token|secret|authorization|cookie|cpf|cartao|card|cvv|api[_-]?key)/i;

/** Remove valores sensíveis de objetos antes de logar (recursivo, limitado). */
export function redactForLog(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[profundidade]";
  if (typeof value === "string")
    return value
      .replace(/eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "[jwt]")
      .replace(/sb_(secret|publishable)_[A-Za-z0-9_-]+/g, "[chave]")
      .replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, "[cpf]")
      .slice(0, 500);
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redactForLog(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 40))
      out[k] = SENSITIVE_KEY.test(k) ? "[oculto]" : redactForLog(v, depth + 1);
    return out;
  }
  return value;
}

/** Redirect interno seguro: só caminho da própria origem, sem // nem \. */
export function safeInternalPath(raw: string | null | undefined, fallback = "/conta"): string {
  if (!raw) return fallback;
  const v = raw.trim();
  if (
    !v.startsWith("/") ||
    v.startsWith("//") ||
    v.includes("\\") ||
    [...v].some((c) => c.charCodeAt(0) < 32)
  )
    return fallback;
  return v;
}
