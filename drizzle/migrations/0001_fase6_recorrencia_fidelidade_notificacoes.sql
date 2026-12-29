-- Recorrências (pedido de compra recorrente). Nenhum pedido é gerado automaticamente.
CREATE TABLE public.subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  product_id text NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 99),
  frequency_days integer NOT NULL CHECK (frequency_days IN (7, 15, 30)),
  next_date date NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'cancelled')),
  cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX subscriptions_user_idx ON public.subscriptions (user_id);
-- Evita duplicidade: no máximo uma recorrência não cancelada por produto e cliente.
CREATE UNIQUE INDEX subscriptions_one_open_per_product ON public.subscriptions (user_id, product_id) WHERE status <> 'cancelled';
GRANT SELECT, INSERT, UPDATE ON public.subscriptions TO authenticated;
GRANT ALL ON public.subscriptions TO service_role;
ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Recorrência: ler as próprias" ON public.subscriptions FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY "Recorrência: criar as próprias" ON public.subscriptions FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid() AND status = 'active');
CREATE POLICY "Recorrência: editar as próprias" ON public.subscriptions FOR UPDATE TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
CREATE TRIGGER subscriptions_updated_at BEFORE UPDATE ON public.subscriptions FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- Regras de estado e data (dependem de "hoje", por isso trigger e não CHECK).
CREATE OR REPLACE FUNCTION public.validate_subscription()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.status = 'cancelled' THEN
      RAISE EXCEPTION 'Recorrência cancelada não pode ser alterada';
    END IF;
    IF NEW.user_id <> OLD.user_id OR NEW.product_id <> OLD.product_id THEN
      RAISE EXCEPTION 'Cliente e produto da recorrência não podem mudar';
    END IF;
  END IF;
  IF NEW.status = 'cancelled' THEN
    NEW.cancelled_at := coalesce(NEW.cancelled_at, now());
  ELSIF NEW.status = 'active' AND (TG_OP = 'INSERT' OR NEW.next_date IS DISTINCT FROM OLD.next_date OR OLD.status <> 'active') THEN
    IF NEW.next_date < (now() AT TIME ZONE 'America/Sao_Paulo')::date + 1 THEN
      RAISE EXCEPTION 'A próxima compra deve ser a partir de amanhã';
    END IF;
    IF NEW.next_date > (now() AT TIME ZONE 'America/Sao_Paulo')::date + 60 THEN
      RAISE EXCEPTION 'A próxima compra deve ser em até 60 dias';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER subscriptions_validate BEFORE INSERT OR UPDATE ON public.subscriptions FOR EACH ROW EXECUTE FUNCTION public.validate_subscription();

-- Fidelidade: livro de movimentações. Cliente só LÊ; apenas o servidor grava.
CREATE TABLE public.loyalty_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('earn', 'redeem', 'expire', 'adjust')),
  points integer NOT NULL CHECK (points <> 0),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'cancelled')),
  description text NOT NULL CHECK (char_length(description) BETWEEN 1 AND 200),
  order_ref text,
  created_at timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz
);
CREATE INDEX loyalty_transactions_user_idx ON public.loyalty_transactions (user_id, created_at DESC);
-- Um crédito por pedido (evita crédito em dobro).
CREATE UNIQUE INDEX loyalty_one_earn_per_order ON public.loyalty_transactions (user_id, order_ref) WHERE kind = 'earn' AND order_ref IS NOT NULL;
GRANT SELECT ON public.loyalty_transactions TO authenticated;
GRANT ALL ON public.loyalty_transactions TO service_role;
ALTER TABLE public.loyalty_transactions ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Fidelidade: ler as próprias" ON public.loyalty_transactions FOR SELECT TO authenticated USING (user_id = auth.uid());

-- Preferências de notificação (cliente controla as próprias).
CREATE TABLE public.notification_preferences (
  user_id uuid PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  order_confirmed boolean NOT NULL DEFAULT true,
  order_preparing boolean NOT NULL DEFAULT true,
  order_out_for_delivery boolean NOT NULL DEFAULT true,
  order_delivered boolean NOT NULL DEFAULT true,
  back_in_stock boolean NOT NULL DEFAULT false,
  recurring_reminder boolean NOT NULL DEFAULT true,
  channel_email boolean NOT NULL DEFAULT true,
  channel_whatsapp boolean NOT NULL DEFAULT false,
  whatsapp_consent_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE ON public.notification_preferences TO authenticated;
GRANT ALL ON public.notification_preferences TO service_role;
ALTER TABLE public.notification_preferences ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Notif. pref.: ler as próprias" ON public.notification_preferences FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY "Notif. pref.: criar as próprias" ON public.notification_preferences FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
CREATE POLICY "Notif. pref.: editar as próprias" ON public.notification_preferences FOR UPDATE TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
CREATE TRIGGER notification_preferences_updated_at BEFORE UPDATE ON public.notification_preferences FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- Consentimento do WhatsApp registrado no servidor ao ativar o canal.
CREATE OR REPLACE FUNCTION public.notification_whatsapp_consent()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NEW.channel_whatsapp AND (TG_OP = 'INSERT' OR NOT OLD.channel_whatsapp) THEN
    NEW.whatsapp_consent_at := now();
  ELSIF NOT NEW.channel_whatsapp THEN
    NEW.whatsapp_consent_at := NULL;
  ELSIF TG_OP = 'UPDATE' THEN
    NEW.whatsapp_consent_at := OLD.whatsapp_consent_at;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER notification_preferences_consent BEFORE INSERT OR UPDATE ON public.notification_preferences FOR EACH ROW EXECUTE FUNCTION public.notification_whatsapp_consent();

-- Histórico de notificações: gravado só pelo servidor; cliente lê e marca como lida.
CREATE TABLE public.notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  event text NOT NULL CHECK (event IN ('order_confirmed', 'order_preparing', 'order_out_for_delivery', 'order_delivered', 'back_in_stock', 'recurring_reminder')),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 500),
  channel text NOT NULL DEFAULT 'in_app' CHECK (channel IN ('in_app', 'email', 'whatsapp', 'push')),
  delivery_status text NOT NULL DEFAULT 'pending' CHECK (delivery_status IN ('pending', 'sent', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at timestamptz
);
CREATE INDEX notifications_user_idx ON public.notifications (user_id, created_at DESC);
GRANT SELECT ON public.notifications TO authenticated;
GRANT UPDATE (read_at) ON public.notifications TO authenticated;
GRANT ALL ON public.notifications TO service_role;
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Notificação: ler as próprias" ON public.notifications FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY "Notificação: marcar as próprias como lidas" ON public.notifications FOR UPDATE TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());