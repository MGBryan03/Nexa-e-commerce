import { useEffect, useState } from "react";
import { STORE_NAME } from "@/config/store";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";
import { authErrorMessage } from "@/lib/account";

export const Route = createFileRoute("/reset-password")({
  head: () => ({
    meta: [
      { name: "robots", content: "noindex, nofollow" },
      { title: `Criar nova senha | ${STORE_NAME}` },
      {
        name: "description",
        content: `Defina uma nova senha para sua conta da loja ${STORE_NAME}.`,
      },
      { property: "og:title", content: `Criar nova senha | ${STORE_NAME}` },
      {
        property: "og:description",
        content: `Defina uma nova senha para sua conta da loja ${STORE_NAME}.`,
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
      { name: "robots", content: "noindex" },
    ],
  }),
  component: ResetPasswordPage,
});

function ResetPasswordPage() {
  const navigate = useNavigate();
  const [ready, setReady] = useState(false);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    // O link do e-mail traz type=recovery; a sessão de recuperação é criada automaticamente.
    const isRecovery = window.location.hash.includes("type=recovery");
    const { data } = supabase.auth.onAuthStateChange((event) => {
      if (event === "PASSWORD_RECOVERY") setReady(true);
    });
    supabase.auth.getSession().then(({ data: { session } }) => {
      if (session && isRecovery) setReady(true);
    });
    return () => data.subscription.unsubscribe();
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (password.length < 6) return setError("A senha deve ter pelo menos 6 caracteres.");
    if (password !== confirm) return setError("As senhas não conferem.");
    setBusy(true);
    const { error } = await supabase.auth.updateUser({ password });
    setBusy(false);
    if (error) return setError(authErrorMessage(error));
    toast.success("Senha alterada com sucesso.");
    navigate({ to: "/conta", replace: true });
  };

  return (
    <div className="min-h-screen bg-background">
      <Header />
      <main className="mx-auto max-w-md px-4 py-14">
        <div className="rounded-2xl border border-border bg-card p-7 shadow-[var(--shadow-card)]">
          <h1 className="text-xl font-bold text-foreground">Criar nova senha</h1>
          {!ready ? (
            <p className="mt-3 text-sm text-muted-foreground">
              Abra esta página pelo link enviado ao seu e-mail. Se o link expirou,{" "}
              <Link to="/conta" className="font-semibold text-primary underline">
                peça um novo
              </Link>
              .
            </p>
          ) : (
            <form className="mt-5 space-y-3" onSubmit={submit}>
              <input
                type="password"
                autoComplete="new-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Nova senha"
                aria-label="Nova senha"
                className="h-11 w-full rounded-lg border border-input bg-background px-3 text-sm outline-none focus:border-primary"
              />
              <input
                type="password"
                autoComplete="new-password"
                required
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                placeholder="Repita a nova senha"
                aria-label="Repita a nova senha"
                className="h-11 w-full rounded-lg border border-input bg-background px-3 text-sm outline-none focus:border-primary"
              />
              {error && (
                <p role="alert" className="animate-mm-in text-sm font-medium text-destructive">
                  {error}
                </p>
              )}
              <button
                disabled={busy}
                className="h-11 w-full rounded-lg bg-primary text-sm font-semibold text-primary-foreground hover:bg-primary-dark disabled:opacity-60"
              >
                {busy ? "Salvando..." : "Salvar nova senha"}
              </button>
            </form>
          )}
        </div>
      </main>
      <Footer />
    </div>
  );
}
