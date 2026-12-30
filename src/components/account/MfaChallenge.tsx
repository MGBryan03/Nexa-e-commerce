import { useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { friendlyMfaError } from "@/lib/mfa-core";

/**
 * Desafio MFA pós-login (senha ou Google): conta com fator verificado
 * (nextLevel aal2) em aal1 não acessa admin nem área sensível até
 * `challengeAndVerify` elevar a sessão. Sem fator, nunca aparece.
 */
export function MfaChallenge({
  onVerified,
  onSignOut,
}: {
  onVerified: () => void | Promise<void>;
  onSignOut: () => void | Promise<void>;
}) {
  const [factorId, setFactorId] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const { data } = await supabase.auth.mfa.listFactors();
      const verified = (data?.totp ?? []).find((f) => f.status === "verified");
      if (alive) setFactorId(verified?.id ?? null);
    })();
    return () => {
      alive = false;
    };
  }, []);

  const verify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!factorId) {
      setError("Nenhum autenticador verificado foi encontrado nesta conta.");
      return;
    }
    setBusy(true);
    setError(null);
    const { error: verifyError } = await supabase.auth.mfa.challengeAndVerify({
      factorId,
      code: code.trim(),
    });
    setBusy(false);
    if (verifyError) {
      setError(friendlyMfaError(verifyError));
      return;
    }
    await onVerified();
  };

  return (
    <section
      aria-label="Verificação em duas etapas"
      className="mx-auto max-w-md rounded-2xl border border-border bg-card p-6"
    >
      <h2 className="font-bold text-foreground">Confirme o código do autenticador</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Esta conta tem autenticação em duas etapas. Informe o código de 6 dígitos para liberar o
        painel e as áreas sensíveis da conta.
      </p>
      <form className="mt-4 space-y-3" onSubmit={verify}>
        <input
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
          inputMode="numeric"
          autoComplete="one-time-code"
          placeholder="Código de 6 dígitos"
          aria-label="Código MFA"
          className="h-11 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus:border-primary"
        />
        {error && (
          <p role="alert" className="text-sm font-medium text-destructive">
            {error}
          </p>
        )}
        <button
          disabled={busy || code.length !== 6 || !factorId}
          className="min-h-11 w-full rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary-dark disabled:opacity-60"
        >
          {busy ? "Verificando..." : "Confirmar código"}
        </button>
        <button
          type="button"
          onClick={() => void onSignOut()}
          className="min-h-11 w-full rounded-lg border border-input px-4 text-sm font-semibold hover:bg-accent"
        >
          Sair desta conta
        </button>
      </form>
    </section>
  );
}
