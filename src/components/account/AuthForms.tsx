import { useState } from "react";
import { STORE_NAME } from "@/config/store";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { lovable } from "@/integrations/lovable/index";
import { authErrorMessage } from "@/lib/account";
import { passwordProblem } from "@/lib/security-core";
import { Logo } from "@/components/Logo";

type Mode = "login" | "signup" | "forgot";

const input =
  "h-11 w-full rounded-lg border border-input bg-background px-3 text-sm outline-none focus:border-primary";
const primaryBtn =
  "h-11 w-full rounded-lg bg-primary text-sm font-semibold text-primary-foreground hover:bg-primary-dark disabled:opacity-60";

export function AuthForms() {
  const [mode, setMode] = useState<Mode>("login");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const [accepted, setAccepted] = useState(false);

  const go = (m: Mode) => {
    setMode(m);
    setError(null);
    setSent(null);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (mode === "login") {
        const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
        if (error) return setError(authErrorMessage(error));
        toast.success(`Bem-vindo de volta à loja ${STORE_NAME}!`);
      } else if (mode === "signup") {
        if (!accepted)
          return setError("Aceite os termos e a política de privacidade para criar a conta.");
        if (name.trim().length < 2) return setError("Informe seu nome.");
        const pw = passwordProblem(password);
        if (pw) return setError(pw);
        const { data, error } = await supabase.auth.signUp({
          email: email.trim(),
          password,
          options: {
            emailRedirectTo: `${window.location.origin}/conta`,
            data: {
              full_name: name.trim(),
              terms_version: "2026-12-29",
              privacy_version: "2026-12-29",
            },
          },
        });
        if (error) return setError(authErrorMessage(error));
        // Confirmação de e-mail desligada no Supabase: signUp já abre sessão
        // e nenhum link é enviado — a mensagem precisa dizer a verdade.
        if (data.session) {
          // AuthProvider troca o formulário pelo painel da conta.
          toast.success(`Conta criada! Bem-vindo à loja ${STORE_NAME}.`);
        } else {
          setSent(
            `Enviamos um link de confirmação para ${email.trim()}. Clique nele para ativar sua conta.`,
          );
        }
      } else {
        const { error } = await supabase.auth.resetPasswordForEmail(email.trim(), {
          redirectTo: `${window.location.origin}/reset-password`,
        });
        if (error) return setError(authErrorMessage(error));
        setSent(
          `Se houver uma conta para ${email.trim()}, você receberá um link para criar uma nova senha.`,
        );
      }
    } finally {
      setBusy(false);
    }
  };

  const google = async () => {
    setError(null);
    const result = await lovable.auth.signInWithOAuth("google", {
      redirect_uri: `${window.location.origin}/conta`,
    });
    if (result.error) setError("Não foi possível entrar com o Google. Tente novamente.");
  };

  const title = {
    login: "Entrar na minha conta",
    signup: "Criar minha conta",
    forgot: "Recuperar senha",
  }[mode];

  return (
    <div className="rounded-2xl border border-border bg-card p-7 shadow-[var(--shadow-card)]">
      <div className="flex justify-center">
        <Logo className="h-12" />
      </div>
      <h1 className="mt-6 text-center text-xl font-bold text-foreground">{title}</h1>
      <p className="mt-1 text-center text-sm text-muted-foreground">
        {mode === "forgot"
          ? "Informe seu e-mail para receber o link de nova senha."
          : `Acompanhe seus pedidos e salve seus endereços na loja ${STORE_NAME}.`}
      </p>

      {sent ? (
        <div
          role="status"
          className="mt-6 rounded-lg border border-border bg-accent p-4 text-sm text-accent-foreground"
        >
          {sent}
          <button
            type="button"
            onClick={() => go("login")}
            className="mt-3 block font-semibold text-primary underline"
          >
            Voltar para entrar
          </button>
        </div>
      ) : (
        <>
          <form className="mt-6 space-y-3" onSubmit={submit}>
            {mode === "signup" && (
              <input
                required
                autoComplete="name"
                maxLength={120}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Seu nome"
                aria-label="Seu nome"
                className={input}
              />
            )}
            <input
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="Seu e-mail"
              aria-label="Seu e-mail"
              className={input}
            />
            {mode !== "forgot" && (
              <input
                type="password"
                required
                {...(mode === "signup" ? { minLength: 10 } : {})}
                autoComplete={mode === "signup" ? "new-password" : "current-password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={
                  mode === "signup"
                    ? "Crie uma senha (mín. 10 caracteres, letras e números)"
                    : "Sua senha"
                }
                aria-label="Senha"
                className={input}
              />
            )}
            {error && (
              <p role="alert" className="animate-mm-in text-sm font-medium text-destructive">
                {error}
              </p>
            )}
            {mode === "signup" && (
              <label className="flex items-start gap-2 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={accepted}
                  onChange={(e) => setAccepted(e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  Li e aceito os{" "}
                  <a className="font-semibold text-primary underline" href="/sobre#termos">
                    termos de uso
                  </a>{" "}
                  e a{" "}
                  <a className="font-semibold text-primary underline" href="/sobre#privacidade">
                    política de privacidade
                  </a>{" "}
                  (versão 2026-12-29).
                </span>
              </label>
            )}
            <button disabled={busy} className={primaryBtn}>
              {busy
                ? "Aguarde..."
                : mode === "login"
                  ? "Entrar"
                  : mode === "signup"
                    ? "Criar conta"
                    : "Enviar link"}
            </button>
          </form>

          {mode !== "forgot" && (
            <>
              <div className="my-4 flex items-center gap-3 text-xs text-muted-foreground">
                <span className="h-px flex-1 bg-border" /> ou{" "}
                <span className="h-px flex-1 bg-border" />
              </div>
              <button
                type="button"
                onClick={google}
                className="flex h-11 w-full items-center justify-center gap-2 rounded-lg border border-input bg-background text-sm font-semibold text-foreground hover:bg-accent"
              >
                <svg viewBox="0 0 24 24" className="size-4" aria-hidden>
                  <path
                    fill="currentColor"
                    d="M21.6 12.2c0-.7-.1-1.4-.2-2H12v3.8h5.4a4.6 4.6 0 0 1-2 3v2.5h3.2c1.9-1.7 3-4.3 3-7.3ZM12 22c2.7 0 5-.9 6.6-2.4l-3.2-2.5c-.9.6-2 1-3.4 1-2.6 0-4.8-1.8-5.6-4.1H3.1v2.6A10 10 0 0 0 12 22Zm-5.6-8c-.2-.6-.3-1.3-.3-2s.1-1.4.3-2V7.4H3.1a10 10 0 0 0 0 9.2L6.4 14Zm5.6-8c1.5 0 2.8.5 3.8 1.5l2.9-2.9A10 10 0 0 0 3.1 7.4L6.4 10C7.2 7.7 9.4 6 12 6Z"
                  />
                </svg>
                Continuar com Google
              </button>
            </>
          )}

          <div className="mt-5 space-y-1 text-center text-sm">
            {mode === "login" && (
              <>
                <button
                  type="button"
                  onClick={() => go("forgot")}
                  className="block w-full text-muted-foreground hover:text-primary"
                >
                  Esqueci minha senha
                </button>
                <button
                  type="button"
                  onClick={() => go("signup")}
                  className="block w-full font-semibold text-primary"
                >
                  Ainda não tem conta? Cadastre-se
                </button>
              </>
            )}
            {mode !== "login" && (
              <button
                type="button"
                onClick={() => go("login")}
                className="font-semibold text-primary"
              >
                Já tenho conta — entrar
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
