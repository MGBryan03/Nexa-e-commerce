import { useEffect, useState } from "react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { friendlyMfaError, passwordChangeProblem, uniqueFriendlyName } from "@/lib/mfa-core";

// Fase 38 — segurança da conta (MFA TOTP do Supabase Auth, revogação de
// outras sessões) e direitos LGPD (exportar dados, solicitar exclusão/
// correção). Nada aqui promete conformidade legal automática.
const btn =
  "inline-flex min-h-11 items-center justify-center rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary-dark disabled:opacity-60";
const ghost =
  "inline-flex min-h-11 items-center justify-center rounded-lg border border-input px-4 text-sm font-semibold hover:bg-accent disabled:opacity-60";
const input =
  "mt-1 min-h-11 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus:border-primary";

type Factor = { id: string; status: string; friendly_name?: string };

export function SecurityPrivacy({ userId, email }: { userId: string; email: string }) {
  const [factors, setFactors] = useState<Factor[]>([]);
  const [enroll, setEnroll] = useState<{ id: string; qr: string; secret: string } | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [requestType, setRequestType] = useState("export");
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [removeCode, setRemoveCode] = useState("");
  const [removePassword, setRemovePassword] = useState("");
  const [mustChangePassword, setMustChangePassword] = useState(false);
  const [detail, setDetail] = useState("");

  const loadFactors = async () => {
    const { data } = await supabase.auth.mfa.listFactors();
    setFactors((data?.totp ?? []) as Factor[]);
  };
  useEffect(() => {
    void loadFactors();
    // Flag da 0035 (report): avisa sem bloquear. Sem a migration, some.
    void (async () => {
      const { data } = await (
        supabase as never as {
          from: (t: string) => {
            select: (c: string) => {
              eq: (
                c: string,
                v: string,
              ) => {
                maybeSingle: () => Promise<{
                  data: { must_change_password?: boolean } | null;
                }>;
              };
            };
          };
        }
      )
        .from("account_security_flags")
        .select("must_change_password")
        .eq("user_id", userId)
        .maybeSingle();
      setMustChangePassword(data?.must_change_password === true);
    })();
  }, [userId]);

  const startEnroll = async () => {
    setBusy(true);
    const { data: existing } = await supabase.auth.mfa.listFactors();
    const friendlyName = uniqueFriendlyName((existing?.totp ?? []).map((f) => f.friendly_name));
    const { data, error } = await supabase.auth.mfa.enroll({
      factorType: "totp",
      friendlyName,
    });
    setBusy(false);
    if (error || !data) {
      toast.error(friendlyMfaError(error));
      return;
    }
    setEnroll({ id: data.id, qr: data.totp.qr_code, secret: data.totp.secret });
  };

  const verify = async () => {
    if (!enroll) return;
    setBusy(true);
    const ch = await supabase.auth.mfa.challenge({ factorId: enroll.id });
    if (ch.error || !ch.data) {
      setBusy(false);
      toast.error(friendlyMfaError(ch.error));
      return;
    }
    const { error } = await supabase.auth.mfa.verify({
      factorId: enroll.id,
      challengeId: ch.data.id,
      code: code.trim(),
    });
    setBusy(false);
    if (error) {
      toast.error(friendlyMfaError(error));
      return;
    }
    setEnroll(null);
    setCode("");
    toast.success("MFA ativado nesta conta.");
    void loadFactors();
  };

  const cancelUnverified = async (id: string) => {
    const { error } = await supabase.auth.mfa.unenroll({ factorId: id });
    if (error) {
      toast.error(friendlyMfaError(error));
      return;
    }
    if (enroll?.id === id) setEnroll(null);
    setCode("");
    toast.success("Cadastro de MFA não confirmado cancelado.");
    void loadFactors();
  };

  // Remover fator verificado exige prova fresca: código do autenticador
  // (challengeAndVerify eleva p/ aal2) ou a senha atual reconfirmada.
  const removeFactor = async (id: string) => {
    if (!removeCode.trim() && !removePassword) {
      toast.error("Informe o código do autenticador ou a senha atual para remover o MFA.");
      return;
    }
    setBusy(true);
    try {
      if (removeCode.trim()) {
        const { error } = await supabase.auth.mfa.challengeAndVerify({
          factorId: id,
          code: removeCode.trim(),
        });
        if (error) throw error;
      } else {
        const { error } = await supabase.auth.signInWithPassword({
          email,
          password: removePassword,
        });
        if (error) throw new Error("Senha atual não confere.");
      }
      const { error } = await supabase.auth.mfa.unenroll({ factorId: id });
      if (error) throw error;
      setRemovingId(null);
      setRemoveCode("");
      setRemovePassword("");
      toast.success("MFA removido.");
      void loadFactors();
    } catch (e) {
      toast.error(
        e instanceof Error && e.message === "Senha atual não confere."
          ? e.message
          : friendlyMfaError(e),
      );
    } finally {
      setBusy(false);
    }
  };

  const changePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    const problem = passwordChangeProblem({ currentPassword, newPassword, confirmPassword });
    if (problem) {
      toast.error(problem);
      return;
    }
    setBusy(true);
    try {
      const { error: reauthError } = await supabase.auth.signInWithPassword({
        email,
        password: currentPassword,
      });
      if (reauthError) throw new Error("Senha atual não confere.");
      const { error } = await supabase.auth.updateUser({ password: newPassword });
      if (error) throw error;
      // Limpa a flag de rotação (0035); sem a migration, ignora.
      await (supabase as never as { rpc: (fn: string) => Promise<{ error: unknown }> }).rpc(
        "mark_password_changed",
      );
      setMustChangePassword(false);
      // Troca de senha encerra as outras sessões; esta continua.
      await supabase.auth.signOut({ scope: "others" });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      toast.success("Senha alterada. Sessões em outros aparelhos foram encerradas.");
    } catch (err) {
      toast.error(
        err instanceof Error && err.message === "Senha atual não confere."
          ? err.message
          : "Não foi possível alterar a senha. Tente novamente.",
      );
    } finally {
      setBusy(false);
    }
  };

  const revokeOthers = async () => {
    if (!window.confirm("Encerrar as sessões em outros aparelhos?")) return;
    const { error } = await supabase.auth.signOut({ scope: "others" });
    if (error) {
      toast.error("Não foi possível encerrar as outras sessões.");
      return;
    }
    toast.success("Outras sessões encerradas.");
  };

  const exportData = async () => {
    setBusy(true);
    try {
      // RPC curada no servidor: sem hashes, notas internas ou custo.
      const { data, error } = await (
        supabase as never as {
          rpc: (fn: string) => Promise<{ data: unknown; error: unknown }>;
        }
      ).rpc("export_my_data");
      if (error || !data) throw new Error("export_failed");
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "meus-dados-mercado-matos.json";
      a.click();
      URL.revokeObjectURL(a.href);
      toast.success("Arquivo com seus dados gerado.");
    } catch {
      toast.error("Não foi possível exportar agora.");
    } finally {
      setBusy(false);
    }
  };

  const sendRequest = async () => {
    setBusy(true);
    const { error } = await (
      supabase as never as {
        from: (t: string) => {
          insert: (v: Record<string, unknown>) => Promise<{ error: unknown }>;
        };
      }
    )
      .from("privacy_requests")
      .insert({
        user_id: userId,
        request_type: requestType,
        detail: detail.trim().slice(0, 1000) || null,
      });
    setBusy(false);
    if (error) {
      toast.error("Não foi possível registrar a solicitação.");
      return;
    }
    setDetail("");
    toast.success("Solicitação registrada. A loja responde pelo canal cadastrado.");
  };

  const verified = factors.filter((f) => f.status === "verified");

  return (
    <div className="space-y-6">
      <section className="rounded-2xl border border-border bg-card p-6">
        <h2 className="font-bold text-foreground">Segurança da conta</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Autenticação em duas etapas (aplicativo autenticador) e sessões. Administradores devem
          manter o MFA ativo.
        </p>
        {verified.length > 0 ? (
          <ul className="mt-4 space-y-2 text-sm">
            {verified.map((f) => (
              <li key={f.id} className="space-y-2">
                <div className="flex items-center justify-between gap-3">
                  <span>MFA ativo{f.friendly_name ? ` — ${f.friendly_name}` : ""}</span>
                  <button
                    className={ghost}
                    aria-expanded={removingId === f.id}
                    onClick={() => setRemovingId(removingId === f.id ? null : f.id)}
                  >
                    Remover
                  </button>
                </div>
                {removingId === f.id && (
                  <div className="space-y-2 rounded-lg border border-input p-3">
                    <p className="text-xs text-muted-foreground">
                      Para remover, confirme com o código do autenticador ou com a senha atual.
                    </p>
                    <input
                      value={removeCode}
                      onChange={(e) => setRemoveCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                      inputMode="numeric"
                      placeholder="Código de 6 dígitos"
                      aria-label="Código MFA para remover"
                      className={input}
                    />
                    <input
                      type="password"
                      autoComplete="current-password"
                      value={removePassword}
                      onChange={(e) => setRemovePassword(e.target.value)}
                      placeholder="Ou informe a senha atual"
                      aria-label="Senha atual para remover MFA"
                      className={input}
                    />
                    <button
                      className={btn}
                      disabled={busy || (!removeCode && !removePassword)}
                      onClick={() => void removeFactor(f.id)}
                    >
                      Confirmar remoção do MFA
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        ) : enroll ? (
          <div className="mt-4 space-y-3">
            <p className="text-sm">
              Escaneie o QR no aplicativo autenticador e confirme com o código de 6 dígitos.
            </p>
            <img src={enroll.qr} alt="QR para ativar MFA" className="size-44 rounded-lg border" />
            <p className="break-all text-xs text-muted-foreground">
              Sem câmera? Chave manual: {enroll.secret}
            </p>
            <input
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
              inputMode="numeric"
              placeholder="Código de 6 dígitos"
              aria-label="Código MFA"
              className={input}
            />
            <div className="flex flex-wrap gap-2">
              <button
                className={btn}
                disabled={busy || code.length !== 6}
                onClick={() => void verify()}
              >
                Confirmar MFA
              </button>
              <button
                className={ghost}
                disabled={busy}
                onClick={() => void cancelUnverified(enroll.id)}
              >
                Cancelar cadastro
              </button>
            </div>
          </div>
        ) : (
          <button className={`${btn} mt-4`} disabled={busy} onClick={() => void startEnroll()}>
            Ativar MFA
          </button>
        )}
        {factors.some((f) => f.status !== "verified") && (
          <ul className="mt-4 space-y-2 text-sm">
            {factors
              .filter((f) => f.status !== "verified")
              .map((f) => (
                <li key={f.id} className="flex items-center justify-between gap-3">
                  <span>MFA não confirmado{f.friendly_name ? ` — ${f.friendly_name}` : ""}</span>
                  <button className={ghost} onClick={() => void cancelUnverified(f.id)}>
                    Cancelar
                  </button>
                </li>
              ))}
          </ul>
        )}
        <form className="mt-6 space-y-2" onSubmit={changePassword}>
          <h3 className="text-sm font-bold text-foreground">Alterar senha</h3>
          {mustChangePassword && (
            <p
              role="alert"
              className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm"
            >
              Sua conta está marcada para trocar a senha antes do lançamento. Troque abaixo e ative
              o MFA.
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            Mínimo de 10 caracteres, com letras e números, diferente da atual. Ao trocar, as sessões
            em outros aparelhos são encerradas.
          </p>
          <input
            type="password"
            autoComplete="current-password"
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
            placeholder="Senha atual"
            aria-label="Senha atual"
            className={input}
          />
          <input
            type="password"
            autoComplete="new-password"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            placeholder="Nova senha (mín. 10, letras e números)"
            aria-label="Nova senha"
            className={input}
          />
          <input
            type="password"
            autoComplete="new-password"
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            placeholder="Confirme a nova senha"
            aria-label="Confirme a nova senha"
            className={input}
          />
          <button className={btn} disabled={busy}>
            Alterar senha e encerrar outras sessões
          </button>
        </form>
        <div className="mt-4">
          <button className={ghost} onClick={() => void revokeOthers()}>
            Encerrar sessões em outros aparelhos
          </button>
        </div>
      </section>

      <section className="rounded-2xl border border-border bg-card p-6">
        <h2 className="font-bold text-foreground">Meus dados (LGPD)</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Exporte uma cópia dos seus dados ou solicite correção/exclusão. Registros comerciais que a
          loja precisa conservar por obrigação legal/fiscal podem ser mantidos pelo prazo aplicável;
          a resposta detalha o que foi feito.
        </p>
        <button className={`${btn} mt-4`} disabled={busy} onClick={() => void exportData()}>
          Exportar meus dados (JSON)
        </button>
        <div className="mt-5 grid gap-3 sm:grid-cols-[180px_1fr_auto]">
          <select
            value={requestType}
            onChange={(e) => setRequestType(e.target.value)}
            aria-label="Tipo de solicitação"
            className={input}
          >
            <option value="access">Acesso</option>
            <option value="correction">Correção</option>
            <option value="export">Exportação</option>
            <option value="deletion">Exclusão</option>
            <option value="consent_revoke">Revogar consentimento</option>
          </select>
          <input
            value={detail}
            maxLength={1000}
            onChange={(e) => setDetail(e.target.value)}
            placeholder="Detalhe (opcional)"
            aria-label="Detalhe da solicitação"
            className={input}
          />
          <button className={btn} disabled={busy} onClick={() => void sendRequest()}>
            Solicitar
          </button>
        </div>
      </section>
    </div>
  );
}
