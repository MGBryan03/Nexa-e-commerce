import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { useRouter } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import type { User } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { needsMfaChallenge } from "@/lib/mfa-core";

type AuthCtx = {
  user: User | null;
  loading: boolean;
  signOut: () => Promise<void>;
  /** Conta com MFA verificado ainda em aal1: admin/sensível bloqueado. */
  mfaRequired: boolean;
  refreshMfa: () => Promise<void>;
};

const Ctx = createContext<AuthCtx | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [mfaRequired, setMfaRequired] = useState(false);

  const refreshMfa = async () => {
    try {
      const { data } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
      setMfaRequired(
        !!data && needsMfaChallenge({ currentLevel: data.currentLevel, nextLevel: data.nextLevel }),
      );
    } catch {
      // Sem leitura de AAL não trava quem não tem MFA; o servidor decide
      // pelo flag MFA_ENFORCEMENT (padrão report).
      setMfaRequired(false);
    }
  };

  useEffect(() => {
    // Único ouvinte de sessão do app.
    const { data } = supabase.auth.onAuthStateChange((event, session) => {
      setUser(session?.user ?? null);
      setLoading(false);
      // Login por senha ou Google (retorno OAuth) cai aqui: se há fator
      // verificado e a sessão está em aal1, exige o desafio.
      if (session?.user) void refreshMfa();
      else setMfaRequired(false);
      if (event !== "SIGNED_IN" && event !== "SIGNED_OUT" && event !== "USER_UPDATED") return;
      router.invalidate();
      if (event !== "SIGNED_OUT") queryClient.invalidateQueries();
    });
    supabase.auth.getUser().then(({ data: { user } }) => {
      setUser(user ?? null);
      setLoading(false);
      if (user) void refreshMfa();
    });
    return () => data.subscription.unsubscribe();
  }, [router, queryClient]);

  const signOut = async () => {
    await queryClient.cancelQueries();
    queryClient.clear();
    // Fase 35: logout limpa cache de páginas e chaves privadas locais;
    // listas/despensa do visitante são do aparelho e permanecem.
    try {
      const { PRIVATE_LOCAL_KEYS } = await import("./pwa-core");
      for (const k of PRIVATE_LOCAL_KEYS) localStorage.removeItem(k);
      navigator.serviceWorker?.controller?.postMessage("CLEAR_PRIVATE");
      if ("caches" in window)
        for (const k of await caches.keys()) if (k.endsWith("-pages")) await caches.delete(k);
    } catch {
      /* limpeza best-effort */
    }
    await supabase.auth.signOut();
  };

  return (
    <Ctx.Provider value={{ user, loading, signOut, mfaRequired, refreshMfa }}>
      {children}
    </Ctx.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useAuth deve ser usado dentro de AuthProvider");
  return ctx;
}
