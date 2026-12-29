-- Fase 35 — PWA: inscrições push por dispositivo (contrato docs/FASE35-PWA.md).
-- Sem credencial VAPID no servidor o envio fica DESATIVADO; esta tabela só
-- guarda inscrições voluntárias criadas pelo cliente logado. Endpoint/chaves
-- são do dono (RLS), nunca lidos por outro cliente; envio futuro só por
-- service_role com VAPID em secrets do servidor.
CREATE TABLE IF NOT EXISTS public.push_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  endpoint text NOT NULL UNIQUE CHECK (endpoint LIKE 'https://%' AND length(endpoint) <= 2048),
  p256dh text NOT NULL CHECK (length(p256dh) BETWEEN 10 AND 512),
  auth_key text NOT NULL CHECK (length(auth_key) BETWEEN 5 AND 512),
  topics text[] NOT NULL DEFAULT ARRAY['pedidos','entregas']
    CHECK (topics <@ ARRAY['pedidos','entregas','ofertas'] AND cardinality(topics) BETWEEN 1 AND 3),
  device_label text NOT NULL DEFAULT '' CHECK (length(device_label) <= 120),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS push_subscriptions_user_idx ON public.push_subscriptions(user_id) WHERE enabled;
ALTER TABLE public.push_subscriptions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS push_subscriptions_owner ON public.push_subscriptions;
CREATE POLICY push_subscriptions_owner ON public.push_subscriptions
  FOR ALL TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
REVOKE ALL ON public.push_subscriptions FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.push_subscriptions TO authenticated;
