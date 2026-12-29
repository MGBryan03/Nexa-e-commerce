CREATE TABLE public.delivery_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  min_order numeric(10,2) NOT NULL DEFAULT 0 CHECK (min_order >= 0),
  delivery_fee numeric(10,2) NOT NULL DEFAULT 9.90 CHECK (delivery_fee >= 0),
  free_threshold numeric(10,2) CHECK (free_threshold IS NULL OR free_threshold >= 0),
  min_lead_minutes int NOT NULL DEFAULT 60 CHECK (min_lead_minutes >= 0),
  max_days_ahead int NOT NULL DEFAULT 14 CHECK (max_days_ahead BETWEEN 1 AND 90),
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT ON public.delivery_settings TO anon, authenticated;
GRANT ALL ON public.delivery_settings TO service_role;
ALTER TABLE public.delivery_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Entrega config: leitura pública" ON public.delivery_settings FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "Entrega config: admin edita" ON public.delivery_settings FOR UPDATE TO authenticated USING (public.has_role(auth.uid(), 'admin')) WITH CHECK (public.has_role(auth.uid(), 'admin'));
GRANT UPDATE ON public.delivery_settings TO authenticated;
CREATE TRIGGER delivery_settings_updated_at BEFORE UPDATE ON public.delivery_settings FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
INSERT INTO public.delivery_settings (id, min_order, delivery_fee, free_threshold) VALUES (true, 0, 9.90, 150);

CREATE TABLE public.delivery_zones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  cep_start char(8) NOT NULL CHECK (cep_start ~ '^[0-9]{8}$'),
  cep_end char(8) NOT NULL CHECK (cep_end ~ '^[0-9]{8}$'),
  fee_override numeric(10,2) CHECK (fee_override IS NULL OR fee_override >= 0),
  active boolean NOT NULL DEFAULT true,
  CHECK (cep_start <= cep_end)
);
GRANT SELECT ON public.delivery_zones TO anon, authenticated;
GRANT INSERT, UPDATE, DELETE ON public.delivery_zones TO authenticated;
GRANT ALL ON public.delivery_zones TO service_role;
ALTER TABLE public.delivery_zones ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Regiões: leitura pública" ON public.delivery_zones FOR SELECT TO anon, authenticated USING (active OR public.has_role(auth.uid(), 'admin'));
CREATE POLICY "Regiões: admin gerencia" ON public.delivery_zones FOR ALL TO authenticated USING (public.has_role(auth.uid(), 'admin')) WITH CHECK (public.has_role(auth.uid(), 'admin'));
INSERT INTO public.delivery_zones (name, cep_start, cep_end) VALUES ('Grande São Paulo', '01000000', '09999999');

CREATE TABLE public.delivery_closures (
  day date PRIMARY KEY,
  reason text NOT NULL
);
GRANT SELECT ON public.delivery_closures TO anon, authenticated;
GRANT INSERT, UPDATE, DELETE ON public.delivery_closures TO authenticated;
GRANT ALL ON public.delivery_closures TO service_role;
ALTER TABLE public.delivery_closures ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Fechamentos: leitura pública" ON public.delivery_closures FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "Fechamentos: admin gerencia" ON public.delivery_closures FOR ALL TO authenticated USING (public.has_role(auth.uid(), 'admin')) WITH CHECK (public.has_role(auth.uid(), 'admin'));
INSERT INTO public.delivery_closures (day, reason) VALUES
 ('2026-11-02','Finados'),('2026-11-15','Proclamação da República'),('2026-11-20','Consciência Negra'),
 ('2026-12-25','Natal'),('2027-01-01','Confraternização Universal');

-- Dias da semana atendidos por faixa (0 = domingo ... 6 = sábado).
ALTER TABLE public.delivery_slots ADD COLUMN weekdays int[] NOT NULL DEFAULT '{1,2,3,4,5,6}';
GRANT UPDATE ON public.delivery_slots TO authenticated;
CREATE POLICY "Faixas: admin edita" ON public.delivery_slots FOR UPDATE TO authenticated USING (public.has_role(auth.uid(), 'admin')) WITH CHECK (public.has_role(auth.uid(), 'admin'));

-- Vagas restantes por dia/faixa (só contagens, nada pessoal).
CREATE OR REPLACE FUNCTION public.slot_availability(_from date, _to date)
RETURNS TABLE (day date, slot_id text, remaining int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT d::date, s.id, GREATEST(s.capacity - count(o.id), 0)::int
  FROM generate_series(_from, LEAST(_to, _from + 60), interval '1 day') d
  CROSS JOIN public.delivery_slots s
  LEFT JOIN public.orders o ON o.delivery_date = d::date AND o.delivery_slot = s.id AND o.status <> 'cancelled'
  WHERE s.active
  GROUP BY d, s.id, s.capacity
$$;
GRANT EXECUTE ON FUNCTION public.slot_availability(date, date) TO anon, authenticated;

DROP FUNCTION public.place_order(uuid, uuid, text, text, text, date, text, text, text, jsonb);
CREATE OR REPLACE FUNCTION public.place_order(
  _idempotency_key uuid, _user_id uuid, _customer_name text, _customer_phone text,
  _cep text, _delivery_address text, _delivery_date date, _delivery_slot text,
  _payment_method text, _notes text, _items jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  existing public.orders;
  cfg public.delivery_settings;
  z public.delivery_zones;
  s public.delivery_slots;
  local_now timestamp := (now() AT TIME ZONE 'America/Sao_Paulo');
  cep_digits text := regexp_replace(coalesce(_cep, ''), '\D', '', 'g');
  phone_digits text := regexp_replace(coalesce(_customer_phone, ''), '\D', '', 'g');
  used int;
  it record;
  p public.products;
  sub numeric(10,2) := 0;
  fee numeric(10,2);
  new_order public.orders;
  problems jsonb := '[]'::jsonb;
BEGIN
  SELECT * INTO existing FROM public.orders WHERE idempotency_key = _idempotency_key;
  IF FOUND THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true, 'id', existing.id, 'order_number', existing.order_number,
      'subtotal', existing.subtotal, 'delivery_fee', existing.delivery_fee, 'discount', existing.discount, 'total', existing.total);
  END IF;
  IF jsonb_typeof(_items) <> 'array' OR jsonb_array_length(_items) = 0 OR jsonb_array_length(_items) > 200 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'empty_cart');
  END IF;

  SELECT * INTO cfg FROM public.delivery_settings WHERE id;
  IF length(cep_digits) <> 8 THEN RETURN jsonb_build_object('ok', false, 'error', 'invalid_cep'); END IF;
  SELECT * INTO z FROM public.delivery_zones WHERE active AND cep_digits BETWEEN cep_start AND cep_end
    ORDER BY fee_override NULLS LAST LIMIT 1;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'out_of_area'); END IF;

  SELECT * INTO s FROM public.delivery_slots WHERE id = _delivery_slot AND active;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'invalid_slot'); END IF;
  IF NOT (extract(dow FROM _delivery_date)::int = ANY (s.weekdays))
     OR EXISTS (SELECT 1 FROM public.delivery_closures WHERE day = _delivery_date) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'closed_day');
  END IF;
  IF _delivery_date + make_interval(hours => s.start_hour) < local_now + make_interval(mins => cfg.min_lead_minutes)
     OR _delivery_date > local_now::date + cfg.max_days_ahead THEN
    RETURN jsonb_build_object('ok', false, 'error', 'slot_unavailable');
  END IF;

  -- Trava por dia/faixa: dois pedidos simultâneos não ocupam a mesma última vaga.
  PERFORM pg_advisory_xact_lock(hashtext('slot:' || _delivery_date::text || ':' || _delivery_slot));
  IF EXISTS (SELECT 1 FROM public.orders WHERE delivery_date = _delivery_date AND delivery_slot = _delivery_slot
      AND status <> 'cancelled' AND regexp_replace(customer_phone, '\D', '', 'g') = phone_digits) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'duplicate_booking');
  END IF;
  SELECT count(*) INTO used FROM public.orders WHERE delivery_date = _delivery_date AND delivery_slot = _delivery_slot AND status <> 'cancelled';
  IF used >= s.capacity THEN RETURN jsonb_build_object('ok', false, 'error', 'slot_full'); END IF;

  FOR it IN SELECT x->>'product_id' AS pid, sum((x->>'quantity')::int)::int AS qty FROM jsonb_array_elements(_items) x GROUP BY 1 LOOP
    SELECT * INTO p FROM public.products WHERE id = it.pid AND active FOR UPDATE;
    IF NOT FOUND THEN
      problems := problems || jsonb_build_object('product_id', it.pid, 'reason', 'unavailable');
    ELSIF it.qty IS NULL OR it.qty < 1 OR it.qty > 999 THEN
      problems := problems || jsonb_build_object('product_id', it.pid, 'reason', 'invalid_quantity');
    ELSIF p.stock IS NOT NULL AND p.stock < it.qty THEN
      problems := problems || jsonb_build_object('product_id', it.pid, 'reason', 'out_of_stock', 'available', p.stock);
    ELSE
      sub := sub + round(p.price * it.qty, 2);
    END IF;
  END LOOP;
  IF jsonb_array_length(problems) > 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'items', 'problems', problems);
  END IF;
  IF sub < cfg.min_order THEN
    RETURN jsonb_build_object('ok', false, 'error', 'below_minimum', 'min_order', cfg.min_order);
  END IF;

  fee := CASE WHEN cfg.free_threshold IS NOT NULL AND sub >= cfg.free_threshold THEN 0
              ELSE coalesce(z.fee_override, cfg.delivery_fee) END;

  INSERT INTO public.orders (idempotency_key, user_id, customer_name, customer_phone, delivery_address,
    delivery_date, delivery_slot, subtotal, delivery_fee, discount, total, payment_method, notes)
  VALUES (_idempotency_key, _user_id, _customer_name, _customer_phone, _delivery_address,
    _delivery_date, _delivery_slot, sub, fee, 0, sub + fee, _payment_method, NULLIF(_notes, ''))
  RETURNING * INTO new_order;

  INSERT INTO public.order_items (order_id, product_id, product_name, product_brand, product_unit, quantity, unit_price, subtotal)
  SELECT new_order.id, pr.id, pr.name, pr.brand, pr.unit, q.qty, pr.price, round(pr.price * q.qty, 2)
  FROM (SELECT x->>'product_id' AS pid, sum((x->>'quantity')::int)::int AS qty FROM jsonb_array_elements(_items) x GROUP BY 1) q
  JOIN public.products pr ON pr.id = q.pid;

  UPDATE public.products pr SET stock = pr.stock - q.qty
  FROM (SELECT x->>'product_id' AS pid, sum((x->>'quantity')::int)::int AS qty FROM jsonb_array_elements(_items) x GROUP BY 1) q
  WHERE pr.id = q.pid AND pr.stock IS NOT NULL;

  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'id', new_order.id, 'order_number', new_order.order_number,
    'subtotal', new_order.subtotal, 'delivery_fee', new_order.delivery_fee, 'discount', new_order.discount, 'total', new_order.total);
END $$;
REVOKE ALL ON FUNCTION public.place_order(uuid, uuid, text, text, text, text, date, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.place_order(uuid, uuid, text, text, text, text, date, text, text, text, jsonb) TO service_role;