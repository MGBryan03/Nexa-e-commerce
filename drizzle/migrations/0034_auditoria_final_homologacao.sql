-- 0034 — Auditoria final de homologação (banco/RPC).
--
-- Corrige, recriando as funções a partir da definição vigente (corpo
-- preservado, grants/RLS/search_path idênticos):
--   1. admin_decide_substitution (0016): applied/removed ajusta
--      orders.subtotal/total pelo price_diff aprovado (nunca negativo)
--      e movimenta estoque na mesma transação (devolve o original
--      faltante já baixado, baixa o substituto; unknown não inventa
--      físico; movements com chave idempotente; itens da reserva
--      consumida acompanham p/ cancelamento posterior não duplicar).
--   2. register_order_item_actual_weight (0008): gate de status
--      (só antes de checked/entregue/cancelado e sem pagamento
--      capturado), estoque ajustado pela diferença de peso quando
--      tracking conhecido, retry idempotente.
--   3. record_payment_event (0015): rejeitado transitório
--      (unknown_charge/invalid_signature/amount_mismatch) não
--      envenena o event_id — replay válido reprocessa; duplicado de
--      processado continua duplicate sem efeito.
--   4. ack/fail_integration_outbox (0012): fencing por worker/lease
--      (_worker_id + _lease_attempt=attempts do claim); worker stale
--      recebe duplicate sem efeito. Parâmetros novos com DEFAULT NULL
--      (compat: chamada legada sem worker mantém o comportamento).
--   5. admin_transition_order (0016): retry já-aplicado (_to =
--      status atual) retorna duplicate mesmo com ops_version antiga.
--   6. order.status_changed (0012): chave de idempotência usa
--      ops_version monotônico, não epoch em segundos.
--   7. Pickup sem zona de entrega ativa: place_order_checkout não
--      exige zona p/ retirada (frete 0); retirada não consome
--      capacidade de entrega (contagem só de fulfillment delivery),
--      duplicate_booking mantido. O wrapper sinaliza o fulfillment
--      ao place_order delegado via GUC transacional (place_order é
--      service_role-only; sem GUC = delivery, comportamento atual).
--   8. stock_tracking normalizado em UPDATE de products.stock
--      (decisão explícita de tracking no mesmo UPDATE é respeitada);
--      manual_confirm_presencial aceita total zero como pago,
--      exige método presencial habilitado na config e bloqueia
--      pedido cancelado/reembolsado (entregue pode confirmar).
--   9. Token guest: duplicate com fingerprint igual rotaciona
--      guest_token_hash p/ o novo token (posse da chave+fingerprint
--      prova a tentativa); token revogado não ressuscita.
--  10. Estorno confirmado (presencial e webhook) chama
--      loyalty_reverse_order_points com a fração acumulada
--      reembolsada (idempotente pela própria função da 0023).
--
-- Idempotente (CREATE OR REPLACE / DROP IF EXISTS / DO blocks).
-- NÃO aplicada em nenhum ambiente por esta frente: aplicar somente
-- em ambiente identificado, após backup com restore provado e
-- homologação; nunca o banco oficial do NexaPDV.

BEGIN;

-- ---------------------------------------------------------------------------
-- 8a) stock_tracking: normalizar em UPDATE quando o stock muda sem
-- decisão explícita de tracking no mesmo UPDATE. Quem escreve
-- stock_tracking junto (admin/inventário) manda; cache escrito pelas
-- RPCs de estoque (sync_stock_cache, só tracked) não é afetado.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.default_product_stock_tracking()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.stock IS NOT NULL AND NEW.stock_tracking = 'unknown' THEN
      NEW.stock_tracking := 'tracked';
    END IF;
  ELSIF NEW.stock IS DISTINCT FROM OLD.stock
        AND NEW.stock_tracking = OLD.stock_tracking THEN
    IF NEW.stock IS NOT NULL AND NEW.stock_tracking = 'unknown' THEN
      NEW.stock_tracking := 'tracked';
    ELSIF NEW.stock IS NULL AND NEW.stock_tracking = 'tracked' THEN
      NEW.stock_tracking := 'unknown';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public.default_product_stock_tracking()
  FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS products_stock_tracking_default ON public.products;
CREATE TRIGGER products_stock_tracking_default
  BEFORE INSERT OR UPDATE OF stock, stock_tracking ON public.products
  FOR EACH ROW EXECUTE FUNCTION public.default_product_stock_tracking();

-- ---------------------------------------------------------------------------
-- 7) place_order (0011) + bypass de zona/capacidade p/ retirada.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.place_order(
  _idempotency_key uuid, _user_id uuid, _customer_name text, _customer_phone text,
  _cep text, _delivery_address text, _delivery_date date, _delivery_slot text,
  _payment_method text, _notes text, _items jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  existing public.orders;
  cfg public.delivery_settings;
  stock_cfg public.stock_settings;
  z public.delivery_zones;
  s public.delivery_slots;
  local_now timestamp := (now() AT TIME ZONE 'America/Sao_Paulo');
  cep_digits text := regexp_replace(coalesce(_cep, ''), '\D', '', 'g');
  phone_digits text := regexp_replace(coalesce(_customer_phone, ''), '\D', '', 'g');
  used int;
  it record;
  agg record;
  p public.products;
  v public.product_variants;
  b public.inventory_balances;
  res public.stock_reservations;
  line_price numeric(10,2);
  grams int;
  order_store uuid;
  sub numeric(10,2) := 0;
  fee numeric(10,2);
  new_order public.orders;
  problems jsonb := '[]'::jsonb;
  avail numeric;
  consume_result jsonb;
  consumed_ids uuid[] := '{}';
  direct_reservation_id uuid;
  mismatch boolean;
  -- 0034: retirada sinalizada pelo place_order_checkout (GUC
  -- transacional). Sem GUC = delivery (legado intacto).
  v_pickup boolean := coalesce(
    current_setting('nexa.checkout_fulfillment', true), '') = 'pickup';
BEGIN
  SELECT * INTO existing FROM public.orders WHERE idempotency_key = _idempotency_key;
  IF FOUND THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true, 'id', existing.id, 'order_number', existing.order_number,
      'subtotal', existing.subtotal, 'delivery_fee', existing.delivery_fee, 'discount', existing.discount, 'total', existing.total);
  END IF;
  IF jsonb_typeof(_items) <> 'array' OR jsonb_array_length(_items) = 0 OR jsonb_array_length(_items) > 200 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'empty_cart');
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(_items) x
             WHERE nullif(x->>'reservation_id', '') IS NOT NULL
               AND (x->>'reservation_id') !~
                 '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_items');
  END IF;

  -- TTL vale mesmo sem cron: reserva vencida libera antes de validar.
  PERFORM public.expire_stock_reservations();
  SELECT * INTO stock_cfg FROM public.stock_settings WHERE id;

  SELECT * INTO cfg FROM public.delivery_settings WHERE id;
  -- 0034: retirada não exige CEP nem zona de entrega ativa.
  IF NOT v_pickup THEN
    IF length(cep_digits) <> 8 THEN RETURN jsonb_build_object('ok', false, 'error', 'invalid_cep'); END IF;
    SELECT * INTO z FROM public.delivery_zones WHERE active AND cep_digits BETWEEN cep_start AND cep_end
      ORDER BY fee_override NULLS LAST LIMIT 1;
    IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'out_of_area'); END IF;
  END IF;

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

  PERFORM pg_advisory_xact_lock(hashtext('slot:' || _delivery_date::text || ':' || _delivery_slot));
  IF EXISTS (SELECT 1 FROM public.orders WHERE delivery_date = _delivery_date AND delivery_slot = _delivery_slot
      AND status <> 'cancelled' AND regexp_replace(customer_phone, '\D', '', 'g') = phone_digits) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'duplicate_booking');
  END IF;
  -- 0034: capacidade é da entrega; retirada não consome nem é
  -- barrada por ela (duplicate_booking acima é mantido p/ os dois).
  IF NOT v_pickup THEN
    SELECT count(*) INTO used FROM public.orders WHERE delivery_date = _delivery_date AND delivery_slot = _delivery_slot AND status <> 'cancelled'
      AND coalesce(fulfillment_type, 'delivery') = 'delivery';
    IF used >= s.capacity THEN RETURN jsonb_build_object('ok', false, 'error', 'slot_full'); END IF;
  END IF;

  -- Locks em ordem canônica: reservas referenciadas (por id), saldos
  -- (produto/variação), produtos e variações. Dois checkouts disputando a
  -- última unidade serializam no saldo, sem oversell e sem deadlock.
  PERFORM 1 FROM public.stock_reservations
  WHERE id IN (SELECT DISTINCT nullif(x->>'reservation_id', '')::uuid
               FROM jsonb_array_elements(_items) x
               WHERE nullif(x->>'reservation_id', '') IS NOT NULL)
  ORDER BY id FOR UPDATE;
  FOR agg IN
    SELECT DISTINCT x->>'product_id' AS pid, nullif(x->>'variant_id', '') AS vid
    FROM jsonb_array_elements(_items) x
    ORDER BY 1, 2
  LOOP
    IF EXISTS (SELECT 1 FROM public.products WHERE id = agg.pid)
       AND (agg.vid IS NULL OR EXISTS (
         SELECT 1 FROM public.product_variants
         WHERE id = agg.vid AND product_id = agg.pid)) THEN
      PERFORM public.ensure_inventory_balance(agg.pid, agg.vid);
    END IF;
  END LOOP;
  PERFORM 1 FROM public.products
  WHERE id IN (SELECT DISTINCT x->>'product_id' FROM jsonb_array_elements(_items) x)
  ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.product_variants
  WHERE id IN (SELECT DISTINCT nullif(x->>'variant_id', '')
               FROM jsonb_array_elements(_items) x
               WHERE nullif(x->>'variant_id', '') IS NOT NULL)
  ORDER BY id FOR UPDATE;

  -- Linhas agrupadas por produto+variação+gramas+reserva (repetida soma).
  FOR it IN
    SELECT x->>'product_id' AS pid,
           nullif(x->>'variant_id', '') AS vid,
           nullif(x->>'estimated_grams', '')::int AS grams,
           nullif(x->>'reservation_id', '')::uuid AS reservation_id,
           sum((x->>'quantity')::int)::int AS qty
    FROM jsonb_array_elements(_items) x GROUP BY 1, 2, 3, 4
    ORDER BY 1, 2
  LOOP
    SELECT * INTO p FROM public.products WHERE id = it.pid AND active;
    IF NOT FOUND THEN
      problems := problems || jsonb_build_object('product_id', it.pid, 'reason', 'unavailable');
      CONTINUE;
    END IF;
    IF order_store IS NULL THEN
      order_store := p.store_id;
    ELSIF p.store_id IS DISTINCT FROM order_store THEN
      problems := problems || jsonb_build_object('product_id', it.pid, 'reason', 'mixed_stores');
      CONTINUE;
    END IF;
    IF it.qty IS NULL OR it.qty < 1 OR it.qty > 999 THEN
      problems := problems || jsonb_build_object('product_id', it.pid, 'reason', 'invalid_quantity');
      CONTINUE;
    END IF;

    v := NULL;
    IF it.vid IS NOT NULL THEN
      SELECT * INTO v FROM public.product_variants
      WHERE id = it.vid AND product_id = p.id AND status = 'active';
      IF NOT FOUND THEN
        problems := problems || jsonb_build_object('product_id', it.pid, 'variant_id', it.vid, 'reason', 'variant_unavailable');
        CONTINUE;
      END IF;
    END IF;

    grams := NULL;
    IF p.sale_mode = 'weight' THEN
      grams := coalesce(it.grams, p.default_grams);
      IF grams IS NULL OR grams < 1
         OR (p.min_increment_grams IS NOT NULL AND grams % p.min_increment_grams <> 0)
         OR p.price_per_kg IS NULL THEN
        problems := problems || jsonb_build_object('product_id', it.pid, 'reason', 'invalid_weight');
        CONTINUE;
      END IF;
      line_price := round(p.price_per_kg * grams / 1000.0, 2);
    ELSE
      line_price := coalesce(v.price, p.price);
    END IF;
    sub := sub + round(line_price * it.qty, 2);
  END LOOP;

  -- Estoque das linhas DIRETAS (sem reserva prévia), agregado por
  -- produto/variação: disponível = físico − reservado − bloqueado − lote
  -- vencido; desconhecido segue a policy. Linha com reservation_id já está
  -- reservada: validar de novo contaria a reserva contra ela mesma.
  FOR agg IN
    SELECT g.pid, g.vid, sum(g.stock_qty)::numeric(14,3) AS stock_qty,
           bool_and(g.confirmed) AS confirmed
    FROM (
      SELECT x->>'product_id' AS pid, nullif(x->>'variant_id', '') AS vid,
             CASE WHEN pr.sale_mode = 'weight'
                  THEN coalesce(nullif(x->>'estimated_grams', '')::int,
                                pr.default_grams) * (x->>'quantity')::int / 1000.0
                  ELSE (x->>'quantity')::int::numeric END AS stock_qty,
             coalesce(x->>'unknown_stock_confirmed', '') = 'true' AS confirmed
      FROM jsonb_array_elements(_items) x
      JOIN public.products pr ON pr.id = x->>'product_id' AND pr.active
      LEFT JOIN public.product_variants vr
        ON vr.id = nullif(x->>'variant_id', '') AND vr.product_id = pr.id
           AND vr.status = 'active'
      WHERE nullif(x->>'reservation_id', '') IS NULL
        AND (nullif(x->>'variant_id', '') IS NULL OR vr.id IS NOT NULL)
        AND (x->>'quantity')::int BETWEEN 1 AND 999
        AND (pr.sale_mode <> 'weight' OR (
          coalesce(nullif(x->>'estimated_grams', '')::int, pr.default_grams) >= 1
          AND pr.price_per_kg IS NOT NULL
          AND (pr.min_increment_grams IS NULL
               OR coalesce(nullif(x->>'estimated_grams', '')::int, pr.default_grams)
                  % pr.min_increment_grams = 0)))
    ) g
    GROUP BY g.pid, g.vid
    ORDER BY g.pid, coalesce(g.vid, '')
  LOOP
    SELECT * INTO b FROM public.inventory_balances
    WHERE product_id = agg.pid
      AND coalesce(variant_id, '') = coalesce(agg.vid, '')
    FOR UPDATE;
    IF NOT FOUND THEN
      problems := problems || jsonb_build_object(
        'product_id', agg.pid, 'variant_id', agg.vid, 'reason', 'unavailable');
    ELSIF public.stock_is_unknown(agg.pid, agg.vid, b.physical_qty) THEN
      IF stock_cfg.unknown_stock_policy = 'unavailable' THEN
        problems := problems || jsonb_build_object(
          'product_id', agg.pid, 'variant_id', agg.vid,
          'reason', 'unknown_stock_unavailable');
      ELSIF NOT agg.confirmed THEN
        problems := problems || jsonb_build_object(
          'product_id', agg.pid, 'variant_id', agg.vid,
          'reason', 'unknown_stock_confirmation_required');
      END IF;
    ELSE
      avail := public.stock_available_qty(
        agg.pid, agg.vid, b.physical_qty, b.reserved_qty, b.blocked_qty);
      IF avail < agg.stock_qty THEN
        problems := problems || jsonb_build_object(
          'product_id', agg.pid, 'variant_id', agg.vid,
          'reason', 'out_of_stock', 'available', avail);
      END IF;
    END IF;
  END LOOP;

  -- Reserva referenciada precisa estar ativa e bater EXATAMENTE com as
  -- linhas que a referenciam (produto/variação/quantidade de saldo):
  -- consumir reserva maior baixaria item que não está no pedido.
  FOR agg IN
    SELECT DISTINCT nullif(x->>'reservation_id', '')::uuid AS reservation_id
    FROM jsonb_array_elements(_items) x
    WHERE nullif(x->>'reservation_id', '') IS NOT NULL
    ORDER BY 1
  LOOP
    SELECT * INTO res FROM public.stock_reservations WHERE id = agg.reservation_id;
    IF NOT FOUND THEN
      problems := problems || jsonb_build_object(
        'reservation_id', agg.reservation_id, 'reason', 'reservation_not_found');
      CONTINUE;
    END IF;
    IF res.status <> 'active' OR res.expires_at <= now() THEN
      problems := problems || jsonb_build_object(
        'reservation_id', agg.reservation_id, 'reason', 'reservation_not_active',
        'status', res.status);
      CONTINUE;
    END IF;
    WITH ord AS (
      SELECT g.pid AS product_id, g.vid AS variant_id,
             sum(g.stock_qty)::numeric(14,3) AS qty
      FROM (
        SELECT x->>'product_id' AS pid, nullif(x->>'variant_id', '') AS vid,
               CASE WHEN pr.sale_mode = 'weight'
                    THEN coalesce(nullif(x->>'estimated_grams', '')::int,
                                  pr.default_grams) * (x->>'quantity')::int / 1000.0
                    ELSE (x->>'quantity')::int::numeric END AS stock_qty
        FROM jsonb_array_elements(_items) x
        JOIN public.products pr ON pr.id = x->>'product_id'
        WHERE nullif(x->>'reservation_id', '')::uuid = agg.reservation_id
      ) g GROUP BY g.pid, g.vid
    ), res_items AS (
      SELECT product_id, variant_id, qty FROM public.stock_reservation_items
      WHERE reservation_id = agg.reservation_id
    )
    SELECT EXISTS (SELECT * FROM ord EXCEPT SELECT * FROM res_items)
        OR EXISTS (SELECT * FROM res_items EXCEPT SELECT * FROM ord)
    INTO mismatch;
    IF mismatch THEN
      problems := problems || jsonb_build_object(
        'reservation_id', agg.reservation_id, 'reason', 'reservation_mismatch');
    END IF;
  END LOOP;

  IF jsonb_array_length(problems) > 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'items', 'problems', problems);
  END IF;
  IF sub < cfg.min_order THEN
    RETURN jsonb_build_object('ok', false, 'error', 'below_minimum', 'min_order', cfg.min_order);
  END IF;

  fee := CASE WHEN v_pickup THEN 0
              WHEN cfg.free_threshold IS NOT NULL AND sub >= cfg.free_threshold THEN 0
              ELSE coalesce(z.fee_override, cfg.delivery_fee) END;

  INSERT INTO public.orders (idempotency_key, user_id, store_id, customer_name, customer_phone, delivery_address,
    delivery_date, delivery_slot, subtotal, delivery_fee, discount, total, payment_method, notes)
  VALUES (_idempotency_key, _user_id, order_store, _customer_name, _customer_phone, _delivery_address,
    _delivery_date, _delivery_slot, sub, fee, 0, sub + fee, _payment_method, NULLIF(_notes, ''))
  RETURNING * INTO new_order;

  INSERT INTO public.order_items (order_id, product_id, product_name, product_brand, product_unit,
    quantity, unit_price, subtotal, sku, ean, variant_id, variant_name, sale_mode,
    estimated_grams, weight_approval_status)
  SELECT new_order.id, pr.id, pr.name, pr.brand, pr.unit, q.qty,
    CASE WHEN pr.sale_mode = 'weight'
         THEN round(pr.price_per_kg * coalesce(q.grams, pr.default_grams) / 1000.0, 2)
         ELSE coalesce(vr.price, pr.price) END,
    round((CASE WHEN pr.sale_mode = 'weight'
         THEN round(pr.price_per_kg * coalesce(q.grams, pr.default_grams) / 1000.0, 2)
         ELSE coalesce(vr.price, pr.price) END) * q.qty, 2),
    coalesce(vr.sku, pr.sku), coalesce(vr.ean, pr.ean), vr.id, vr.name, pr.sale_mode,
    CASE WHEN pr.sale_mode = 'weight' THEN coalesce(q.grams, pr.default_grams) END,
    CASE WHEN pr.sale_mode = 'weight' THEN 'pending' ELSE 'not_required' END
  FROM (SELECT x->>'product_id' AS pid,
               nullif(x->>'variant_id', '') AS vid,
               nullif(x->>'estimated_grams', '')::int AS grams,
               sum((x->>'quantity')::int)::int AS qty
        FROM jsonb_array_elements(_items) x GROUP BY 1, 2, 3) q
  JOIN public.products pr ON pr.id = q.pid
  LEFT JOIN public.product_variants vr ON vr.id = q.vid AND vr.product_id = pr.id;

  -- Reservas prévias: consome (baixa uma vez). Falha aqui derruba a
  -- transação inteira, pedido inclusive: nunca pedido sem baixa nem
  -- baixa sem pedido.
  FOR agg IN
    SELECT DISTINCT nullif(x->>'reservation_id', '')::uuid AS reservation_id
    FROM jsonb_array_elements(_items) x
    WHERE nullif(x->>'reservation_id', '') IS NOT NULL
    ORDER BY 1
  LOOP
    consume_result := public.consume_stock_reservation(agg.reservation_id, new_order.id);
    IF NOT coalesce((consume_result->>'ok')::boolean, false) THEN
      RAISE EXCEPTION 'reservation_consume_failed:%',
        coalesce(consume_result->>'error', 'unknown');
    END IF;
    consumed_ids := consumed_ids || agg.reservation_id;
  END LOOP;

  -- Linhas diretas: reserva já consumida do pedido + baixa do físico uma
  -- vez por produto/variação (movement 'sale'), cache legado atualizado.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(_items) x
             WHERE nullif(x->>'reservation_id', '') IS NULL) THEN
    INSERT INTO public.stock_reservations
      (status, idempotency_key, order_id, user_id, expires_at, consumed_at, metadata)
    VALUES ('consumed', 'place-order:' || _idempotency_key::text, new_order.id,
            _user_id, now(), now(),
            jsonb_build_object('source', 'place_order'))
    RETURNING id INTO direct_reservation_id;

    FOR agg IN
      SELECT g.pid, g.vid, sum(g.stock_qty)::numeric(14,3) AS stock_qty,
             bool_and(g.confirmed) AS confirmed
      FROM (
        SELECT x->>'product_id' AS pid, nullif(x->>'variant_id', '') AS vid,
               CASE WHEN pr.sale_mode = 'weight'
                    THEN coalesce(nullif(x->>'estimated_grams', '')::int,
                                  pr.default_grams) * (x->>'quantity')::int / 1000.0
                    ELSE (x->>'quantity')::int::numeric END AS stock_qty,
               coalesce(x->>'unknown_stock_confirmed', '') = 'true' AS confirmed
        FROM jsonb_array_elements(_items) x
        JOIN public.products pr ON pr.id = x->>'product_id'
        WHERE nullif(x->>'reservation_id', '') IS NULL
      ) g
      GROUP BY g.pid, g.vid
      ORDER BY g.pid, coalesce(g.vid, '')
    LOOP
      SELECT * INTO b FROM public.inventory_balances
      WHERE product_id = agg.pid
        AND coalesce(variant_id, '') = coalesce(agg.vid, '')
      FOR UPDATE;
      INSERT INTO public.stock_reservation_items
        (reservation_id, product_id, variant_id, qty, unit, unknown_stock_confirmed)
      VALUES (direct_reservation_id, agg.pid, agg.vid, agg.stock_qty, b.unit,
              agg.confirmed);
      UPDATE public.inventory_balances
      SET physical_qty = CASE
            WHEN public.stock_is_unknown(agg.pid, agg.vid, physical_qty)
            THEN physical_qty ELSE physical_qty - agg.stock_qty END
      WHERE id = b.id
      RETURNING * INTO b;
      PERFORM public.record_stock_movement(
        agg.pid, agg.vid, b.store_id, 'sale',
        -agg.stock_qty, 0, 0, b.physical_qty, b.reserved_qty, b.blocked_qty,
        'Venda no pedido ' || new_order.order_number, 'checkout', _user_id,
        new_order.id, NULL, direct_reservation_id, NULL, NULL,
        'place-order-sale:' || new_order.id || ':' || agg.pid || ':'
          || coalesce(agg.vid, ''),
        jsonb_build_object('unknown_stock',
          public.stock_is_unknown(agg.pid, agg.vid, b.physical_qty),
          'unknown_stock_confirmed', agg.confirmed));
      PERFORM public.sync_stock_cache(agg.pid, agg.vid, b.physical_qty);
    END LOOP;
  END IF;

  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'id', new_order.id, 'order_number', new_order.order_number,
    'subtotal', new_order.subtotal, 'delivery_fee', new_order.delivery_fee, 'discount', new_order.discount, 'total', new_order.total,
    'stock_reservation_id', direct_reservation_id,
    'consumed_reservation_ids', to_jsonb(consumed_ids));
END $$;
REVOKE ALL ON FUNCTION public.place_order(uuid, uuid, text, text, text, text, date, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.place_order(uuid, uuid, text, text, text, text, date, text, text, text, jsonb) TO service_role;

-- ---------------------------------------------------------------------------
-- 7+9) place_order_checkout (0014): pickup sem zona + rotação de token.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.place_order_checkout(
  _idempotency_key uuid, _user_id uuid, _customer_name text,
  _customer_phone text, _cep text, _delivery_address text,
  _delivery_date date, _delivery_slot text, _payment_method text,
  _notes text, _items jsonb, _coupon_code text DEFAULT NULL,
  _fulfillment_type text DEFAULT 'delivery',
  _delivery_instructions text DEFAULT NULL,
  _substitution_preference text DEFAULT 'contact_me',
  _guest_token_hash text DEFAULT NULL,
  _checkout_fingerprint text DEFAULT NULL,
  _abandoned_session_key_hash text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  fulfillment text := coalesce(nullif(trim(coalesce(_fulfillment_type, '')), ''),
                               'delivery');
  substitution text := coalesce(
    nullif(trim(coalesce(_substitution_preference, '')), ''), 'contact_me');
  coupon text := nullif(upper(trim(coalesce(_coupon_code, ''))), '');
  cep_digits text := regexp_replace(coalesce(_cep, ''), '\D', '', 'g');
  delegate_cep text;
  delegate_address text;
  existing public.orders;
  ord public.orders;
  result jsonb;
  applied jsonb := '[]'::jsonb;
  shipping_discount_cents integer := 0;
  guest_rotated boolean := false;
  has_promo boolean := to_regprocedure(
    'public.place_order_promo(uuid,uuid,text,text,text,text,date,text,text,text,jsonb,text)')
    IS NOT NULL;
BEGIN
  IF fulfillment NOT IN ('delivery', 'pickup')
     OR substitution NOT IN ('contact_me', 'replace_similar', 'remove_item')
     OR (_guest_token_hash IS NOT NULL
         AND _guest_token_hash !~ '^[0-9a-f]{64}$')
     OR (_checkout_fingerprint IS NOT NULL
         AND _checkout_fingerprint !~ '^[0-9a-f]{64}$')
     OR (_abandoned_session_key_hash IS NOT NULL
         AND _abandoned_session_key_hash !~ '^[0-9a-f]{64}$')
     OR char_length(coalesce(_delivery_instructions, '')) > 500 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_checkout');
  END IF;
  IF fulfillment = 'delivery'
     AND (length(cep_digits) <> 8
          OR nullif(trim(coalesce(_delivery_address, '')), '') IS NULL) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_checkout');
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('place-order-checkout:' || _idempotency_key::text));
  SELECT * INTO existing FROM public.orders
  WHERE idempotency_key = _idempotency_key;
  IF FOUND THEN
    IF existing.checkout_fingerprint IS NOT NULL
       AND _checkout_fingerprint IS NOT NULL
       AND existing.checkout_fingerprint <> _checkout_fingerprint THEN
      RETURN jsonb_build_object(
        'ok', false, 'error', 'idempotency_conflict', 'id', existing.id,
        'order_number', existing.order_number);
    END IF;
    -- 0034: posse da idempotency_key + fingerprint IGUAL prova a
    -- tentativa: rotaciona o hash p/ o token novo desta chamada (o
    -- anterior morre) e o servidor emite o novo. Fingerprint ausente/
    -- divergente ou token revogado: nada rotaciona.
    IF _guest_token_hash IS NOT NULL
       AND existing.checkout_fingerprint IS NOT NULL
       AND _checkout_fingerprint IS NOT NULL
       AND existing.checkout_fingerprint = _checkout_fingerprint
       AND existing.guest_token_revoked_at IS NULL THEN
      UPDATE public.orders SET
        guest_token_hash = _guest_token_hash,
        guest_token_expires_at = now() + interval '90 days'
      WHERE id = existing.id
      RETURNING * INTO existing;
      guest_rotated := true;
    END IF;
    IF has_promo AND to_regclass('public.order_promotions') IS NOT NULL THEN
      EXECUTE 'SELECT coalesce(jsonb_agg(jsonb_build_object('
        || '''promotion_id'', op.promotion_id, ''name'', op.promotion_name,'
        || '''type'', op.promotion_type, ''coupon_code'', op.coupon_code,'
        || '''discount_cents'', op.discount_cents) ORDER BY op.created_at),'
        || '''[]''::jsonb) FROM public.order_promotions op WHERE op.order_id = $1'
        INTO applied USING existing.id;
    END IF;
    RETURN jsonb_build_object(
      'ok', true, 'duplicate', true, 'id', existing.id,
      'order_number', existing.order_number, 'subtotal', existing.subtotal,
      'delivery_fee', existing.delivery_fee, 'discount', existing.discount,
      'total', existing.total, 'coupon_code', coupon,
      'promotions', applied, 'fulfillment_type', existing.fulfillment_type,
      'guest_token_set', existing.guest_token_hash IS NOT NULL,
      'guest_token_rotated', guest_rotated);
  END IF;

  IF fulfillment = 'pickup' THEN
    -- 0034: sem CEP-âncora nem zona ativa — o place_order delegado
    -- reconhece a retirada pelo GUC transacional abaixo e não exige
    -- zona nem consome capacidade de entrega (frete 0).
    delegate_cep := NULL;
    delegate_address := 'Retirada na loja';
  ELSE
    delegate_cep := cep_digits;
    delegate_address := _delivery_address;
  END IF;

  PERFORM set_config('nexa.checkout_fulfillment', fulfillment, true);
  IF has_promo THEN
    result := public.place_order_promo(
      _idempotency_key, _user_id, _customer_name, _customer_phone,
      delegate_cep, delegate_address, _delivery_date, _delivery_slot,
      _payment_method, _notes, _items, coupon);
  ELSE
    IF coupon IS NOT NULL THEN
      -- Sem a 0013, cupom nunca é ignorado em silêncio.
      RAISE EXCEPTION 'invalid_coupon:coupon_unavailable';
    END IF;
    result := public.place_order(
      _idempotency_key, _user_id, _customer_name, _customer_phone,
      delegate_cep, delegate_address, _delivery_date, _delivery_slot,
      _payment_method, _notes, _items);
  END IF;
  IF coalesce((result->>'ok')::boolean, false) IS NOT TRUE THEN
    RETURN result;
  END IF;
  IF coalesce((result->>'duplicate')::boolean, false) THEN
    -- Corrida resolvida no legado (chave criada fora deste wrapper):
    -- não sobrescreve checkout/token do pedido original.
    SELECT * INTO existing FROM public.orders
    WHERE id = (result->>'id')::uuid;
    RETURN result || jsonb_build_object(
      'fulfillment_type', existing.fulfillment_type,
      'guest_token_set', existing.guest_token_hash IS NOT NULL);
  END IF;

  SELECT * INTO ord FROM public.orders
  WHERE id = (result->>'id')::uuid FOR UPDATE;

  IF fulfillment = 'pickup' AND has_promo
     AND to_regclass('public.order_promotions') IS NOT NULL THEN
    -- Cupom de frete grátis em retirada: inaplicável, derruba tudo
    -- (mesma semântica de qualquer cupom inaplicável da 0013).
    IF coupon IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.order_promotions op
      JOIN public.promotions p ON p.id = op.promotion_id
      WHERE op.order_id = ord.id AND op.coupon_code = coupon
        AND p.type = 'free_shipping') THEN
      RAISE EXCEPTION 'invalid_coupon:not_applicable';
    END IF;
    -- Automática de frete grátis: sai do snapshot e libera o resgate,
    -- para o desconto não vazar do frete (zerado) p/ a mercadoria.
    SELECT coalesce(sum(op.discount_cents), 0)::integer
    INTO shipping_discount_cents
    FROM public.order_promotions op
    JOIN public.promotions p ON p.id = op.promotion_id
    WHERE op.order_id = ord.id AND p.type = 'free_shipping';
    IF shipping_discount_cents > 0 THEN
      UPDATE public.promotion_redemptions r
      SET status = 'released', released_at = now(),
          release_reason = 'pickup_no_shipping'
      FROM public.promotions p
      WHERE r.order_id = ord.id AND r.status = 'redeemed'
        AND p.id = r.promotion_id AND p.type = 'free_shipping';
      DELETE FROM public.order_promotions op
      USING public.promotions p
      WHERE op.order_id = ord.id AND p.id = op.promotion_id
        AND p.type = 'free_shipping';
      applied := coalesce((
        SELECT jsonb_agg(elem) FROM jsonb_array_elements(
          coalesce(result->'promotions', '[]'::jsonb)) elem
        WHERE elem->>'type' <> 'free_shipping'), '[]'::jsonb);
      result := result || jsonb_build_object('promotions', applied);
    END IF;
  END IF;

  UPDATE public.orders SET
    fulfillment_type = fulfillment,
    delivery_instructions =
      nullif(trim(coalesce(_delivery_instructions, '')), ''),
    substitution_preference = substitution,
    delivery_cep = CASE WHEN fulfillment = 'pickup' THEN NULL
                        ELSE cep_digits END,
    delivery_address = CASE WHEN fulfillment = 'pickup' THEN NULL
                            ELSE delivery_address END,
    delivery_fee = CASE WHEN fulfillment = 'pickup' THEN 0
                        ELSE delivery_fee END,
    discount = CASE WHEN fulfillment = 'pickup'
      THEN GREATEST(0, round(discount
             - shipping_discount_cents / 100.0, 2))
      ELSE discount END,
    total = CASE WHEN fulfillment = 'pickup'
      THEN GREATEST(0, round(subtotal
             - GREATEST(0, round(discount
                 - shipping_discount_cents / 100.0, 2)), 2))
      ELSE total END,
    guest_token_hash = coalesce(guest_token_hash, _guest_token_hash),
    checkout_fingerprint =
      coalesce(checkout_fingerprint, _checkout_fingerprint)
  WHERE id = ord.id
  RETURNING * INTO ord;

  IF _abandoned_session_key_hash IS NOT NULL THEN
    UPDATE public.abandoned_carts
    SET status = 'converted', converted_order_id = ord.id,
        last_seen_at = now()
    WHERE session_key_hash = _abandoned_session_key_hash
      AND status IN ('active', 'recovered');
  END IF;

  RETURN result || jsonb_build_object(
    'subtotal', ord.subtotal, 'delivery_fee', ord.delivery_fee,
    'discount', ord.discount, 'total', ord.total,
    'fulfillment_type', ord.fulfillment_type,
    'guest_token_set', ord.guest_token_hash IS NOT NULL);
END $$;
REVOKE ALL ON FUNCTION public.place_order_checkout(
  uuid, uuid, text, text, text, text, date, text, text, text, jsonb, text,
  text, text, text, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.place_order_checkout(
  uuid, uuid, text, text, text, text, date, text, text, text, jsonb, text,
  text, text, text, text, text, text)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 5) admin_transition_order (0016): duplicate antes do conflito de versão.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_transition_order(
  _order_id uuid, _to text, _expected_version integer,
  _reason text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_from text;
  v_legacy_from text;
  v_legacy_to text;
  v_reason text := nullif(trim(coalesce(_reason, '')), '');
  v_payment_override boolean := false;
  v_open_items integer;
  v_open_substitutions integer;
  v_weight_pending integer;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF _order_id IS NULL OR _expected_version IS NULL
     OR _to IS NULL OR _to NOT IN (
       'received', 'awaiting_payment', 'confirmed', 'picking',
       'awaiting_substitution', 'checked', 'packed', 'ready',
       'out_for_delivery', 'delivered', 'cancelled')
     OR char_length(coalesce(v_reason, '')) > 500 THEN
    RAISE EXCEPTION 'invalid_operational_transition';
  END IF;

  SELECT * INTO v_order FROM public.orders o
  WHERE o.id = _order_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'order_not_found'; END IF;
  v_from := v_order.operational_status;
  v_legacy_from := v_order.status;
  -- 0034: retry de transição já aplicada é duplicate mesmo com
  -- ops_version antiga (a resposta da 1ª chamada pode ter se
  -- perdido). Só o já-aplicado afrouxa; qualquer outra transição
  -- com versão velha continua conflito abaixo.
  IF _to = v_from THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true,
      'order_id', v_order.id, 'from', v_from, 'to', _to,
      'legacy_status', v_order.status,
      'ops_version', v_order.ops_version);
  END IF;
  IF v_order.ops_version <> _expected_version THEN
    RAISE EXCEPTION 'ops_version_conflict'
      USING ERRCODE = '40001',
            DETAIL = 'expected ' || _expected_version
                     || ', current ' || v_order.ops_version;
  END IF;
  IF NOT public.order_ops_transition_ok(
       v_from, _to, v_order.fulfillment_type) THEN
    RAISE EXCEPTION 'invalid_operational_transition:%->%', v_from, _to
      USING ERRCODE = 'check_violation';
  END IF;
  IF _to = 'cancelled' AND v_reason IS NULL THEN
    RAISE EXCEPTION 'cancellation_reason_required';
  END IF;

  -- Pagamento online não confirmado não confirma pedido em silêncio:
  -- exige transação capturada (0015) ou motivo explícito auditado.
  IF _to = 'confirmed'
     AND v_order.payment_method IN ('pix_online', 'card_online')
     AND NOT EXISTS (
       SELECT 1 FROM public.payment_transactions tx
       WHERE tx.order_id = v_order.id
         AND tx.status IN ('authorized', 'paid', 'partially_refunded'))
  THEN
    IF v_reason IS NULL THEN
      RAISE EXCEPTION 'payment_not_confirmed_requires_reason';
    END IF;
    v_payment_override := true;
  END IF;

  IF _to IN ('picking', 'awaiting_substitution', 'checked') THEN
    PERFORM public.order_ops_ensure_picking(v_order.id);
  END IF;

  -- Conferência exige separação completa e resolvida.
  IF _to = 'checked' THEN
    SELECT count(*) INTO v_open_substitutions
    FROM public.order_substitutions s
    WHERE s.order_id = v_order.id
      AND s.status IN ('pending', 'approved');
    IF v_open_substitutions > 0 THEN
      RAISE EXCEPTION 'substitution_unresolved'
        USING DETAIL = v_open_substitutions
                       || ' substitution(s) still open';
    END IF;
    SELECT count(*) INTO v_open_items
    FROM public.order_item_picking pk
    WHERE pk.order_id = v_order.id
      AND pk.picked_qty < pk.requested_qty
      AND NOT EXISTS (
        SELECT 1 FROM public.order_substitutions s
        WHERE s.item_id = pk.item_id
          AND s.status IN ('applied', 'removed'));
    IF v_open_items > 0 THEN
      RAISE EXCEPTION 'picking_incomplete'
        USING DETAIL = v_open_items || ' item(s) short or unavailable';
    END IF;
    SELECT count(*) INTO v_weight_pending
    FROM public.order_items oi
    WHERE oi.order_id = v_order.id
      AND (oi.weight_approval_status = 'pending'
        OR (oi.weight_approval_status = 'rejected'
          AND NOT EXISTS (
            SELECT 1 FROM public.order_substitutions s
            WHERE s.item_id = oi.id
              AND s.status IN ('applied', 'removed'))));
    IF v_weight_pending > 0 THEN
      RAISE EXCEPTION 'weight_approval_pending'
        USING DETAIL = v_weight_pending
          || ' weight item(s) without approved actual weight';
    END IF;
  END IF;

  -- Pronto só sai de embalado (a máquina já garante; trava explícita
  -- para a regra sobreviver a uma futura flexibilização da máquina).
  IF _to = 'ready' AND v_from <> 'packed' THEN
    RAISE EXCEPTION 'ready_requires_packed'
      USING ERRCODE = 'check_violation';
  END IF;

  v_legacy_to := public.order_ops_legacy_status(_to);
  UPDATE public.orders SET
    operational_status = _to,
    status = v_legacy_to,
    ops_version = ops_version + 1,
    confirmed_at = CASE WHEN _to = 'confirmed'
      THEN coalesce(confirmed_at, now()) ELSE confirmed_at END,
    picking_started_at = CASE WHEN _to = 'picking'
      THEN coalesce(picking_started_at, now())
      ELSE picking_started_at END,
    checked_at = CASE WHEN _to = 'checked' THEN now()
      ELSE checked_at END,
    checked_by = CASE WHEN _to = 'checked' THEN auth.uid()
      ELSE checked_by END,
    packed_at = CASE WHEN _to = 'packed' THEN now()
      ELSE packed_at END,
    packed_by = CASE WHEN _to = 'packed' THEN auth.uid()
      ELSE packed_by END,
    ready_at = CASE WHEN _to = 'ready' THEN now() ELSE ready_at END,
    dispatched_at = CASE WHEN _to = 'out_for_delivery' THEN now()
      ELSE dispatched_at END,
    delivered_at = CASE WHEN _to = 'delivered' THEN now()
      ELSE delivered_at END,
    cancelled_at = CASE WHEN _to = 'cancelled' THEN now()
      ELSE cancelled_at END
  WHERE id = v_order.id
  RETURNING * INTO v_order;

  PERFORM public.order_ops_insert_event(
    v_order.id,
    CASE WHEN _to = 'cancelled' THEN 'order.cancelled'
         ELSE 'order.operational_transition' END,
    v_from, _to, auth.uid(), v_reason,
    jsonb_build_object(
      'legacy_from', v_legacy_from,
      'legacy_to', v_legacy_to,
      'fulfillment_type', v_order.fulfillment_type,
      'ops_version', v_order.ops_version,
      'payment_override', v_payment_override));

  RETURN jsonb_build_object('ok', true, 'duplicate', false,
    'order_id', v_order.id, 'from', v_from, 'to', _to,
    'legacy_status', v_order.status,
    'ops_version', v_order.ops_version);
END $$;
REVOKE ALL ON FUNCTION public.admin_transition_order(
  uuid, text, integer, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_transition_order(
  uuid, text, integer, text) TO authenticated, service_role;


-- ---------------------------------------------------------------------------
-- 1) admin_decide_substitution (0016): dinheiro + estoque na decisão final.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_decide_substitution(
  _substitution_id uuid, _decision text, _decision_source text,
  _approved_action text DEFAULT NULL,
  _financial_approved boolean DEFAULT false,
  _reason text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_sub public.order_substitutions%ROWTYPE;
  v_product public.products%ROWTYPE;
  v_variant public.product_variants%ROWTYPE;
  v_original_product public.products%ROWTYPE;
  v_order_id uuid;
  v_reason text := nullif(trim(coalesce(_reason, '')), '');
  v_unit_cents integer;
  v_diff_cents integer;
  v_available numeric;
  v_from text;
  v_final boolean;
  v_approved_action text;
  -- 0034: ajuste financeiro/estoque da decisão final.
  v_new_subtotal_cents integer;
  v_new_total_cents integer;
  v_move record;
  v_balance public.inventory_balances;
  v_unknown boolean;
  v_reservation_id uuid;
  v_res_item public.stock_reservation_items;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF _substitution_id IS NULL
     OR _decision IS NULL OR _decision NOT IN (
       'approved', 'rejected', 'applied', 'removed')
     OR _decision_source IS NULL
     OR _decision_source NOT IN ('customer', 'admin')
     OR (_approved_action IS NOT NULL
         AND _approved_action NOT IN ('substitute', 'removal'))
     OR (_decision <> 'approved' AND _approved_action IS NOT NULL)
     OR char_length(coalesce(v_reason, '')) > 500 THEN
    RAISE EXCEPTION 'invalid_substitution_decision';
  END IF;

  SELECT s.order_id INTO v_order_id
  FROM public.order_substitutions s WHERE s.id = _substitution_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'substitution_not_found'; END IF;
  SELECT * INTO v_order FROM public.orders o
  WHERE o.id = v_order_id FOR UPDATE;
  SELECT * INTO v_sub FROM public.order_substitutions s
  WHERE s.id = _substitution_id FOR UPDATE;
  IF v_sub.status NOT IN ('pending', 'approved') THEN
    RAISE EXCEPTION 'substitution_already_decided:%', v_sub.status;
  END IF;
  IF v_order.operational_status NOT IN (
       'picking', 'awaiting_substitution') THEN
    RAISE EXCEPTION 'substitution_not_open:%',
      v_order.operational_status;
  END IF;
  IF _decision = 'approved' AND v_sub.status <> 'pending' THEN
    RAISE EXCEPTION 'substitution_already_decided:%', v_sub.status;
  END IF;

  -- Preferência do cliente manda no caminho da decisão.
  IF v_sub.preference = 'remove_item' THEN
    IF _decision = 'applied' OR _decision = 'approved' THEN
      RAISE EXCEPTION 'decision_not_allowed_for_preference';
    END IF;
    IF _decision = 'removed' AND _decision_source <> 'customer' THEN
      RAISE EXCEPTION 'removal_requires_customer_preference';
    END IF;
  ELSIF v_sub.preference = 'replace_similar' THEN
    IF _decision = 'applied' AND v_sub.status = 'pending'
       AND _decision_source <> 'admin' THEN
      RAISE EXCEPTION 'decision_not_allowed_for_preference';
    END IF;
    IF _decision = 'removed' AND NOT (
         v_sub.status = 'approved'
         AND v_sub.decision_source = 'customer') THEN
      RAISE EXCEPTION 'customer_approval_required';
    END IF;
  ELSE -- contact_me
    IF _decision = 'approved' AND _decision_source <> 'customer' THEN
      RAISE EXCEPTION 'customer_approval_required';
    END IF;
    IF _decision IN ('applied', 'removed') AND NOT (
         v_sub.status = 'approved'
         AND v_sub.decision_source = 'customer') THEN
      RAISE EXCEPTION 'customer_approval_required';
    END IF;
  END IF;

  v_approved_action := CASE WHEN _decision = 'approved'
    THEN coalesce(_approved_action, 'substitute')
    ELSE v_sub.approved_action END;
  IF _decision = 'applied' AND v_sub.status = 'approved'
     AND v_sub.approved_action <> 'substitute' THEN
    RAISE EXCEPTION 'approved_action_mismatch';
  END IF;
  IF _decision = 'removed' AND v_sub.status = 'approved'
     AND v_sub.approved_action <> 'removal' THEN
    RAISE EXCEPTION 'approved_action_mismatch';
  END IF;
  IF _decision = 'approved' AND v_approved_action = 'substitute'
     AND v_sub.substitute_product_id IS NULL THEN
    RAISE EXCEPTION 'substitute_required';
  END IF;

  -- Recalcula o diff do catálogo atual (preço pode ter mudado entre
  -- pedir e decidir); remoção devolve a parte proporcional original.
  v_unit_cents := v_sub.substitute_unit_price_cents;
  IF _decision = 'rejected' THEN
    -- Rejeitar é sempre possível: não depende de catálogo/estoque
    -- atuais do substituto e mantém o diff registrado no pedido.
    v_diff_cents := v_sub.price_diff_cents;
  ELSIF _decision = 'removed'
     OR (_decision = 'approved' AND v_approved_action = 'removal')
     OR v_sub.substitute_product_id IS NULL THEN
    v_diff_cents := -v_sub.original_subtotal_cents;
  ELSE
    SELECT * INTO v_product FROM public.products p
    WHERE p.id = v_sub.substitute_product_id;
    IF NOT FOUND OR NOT v_product.active
       OR v_product.status <> 'active' THEN
      RAISE EXCEPTION 'substitute_unavailable';
    END IF;
    IF v_sub.substitute_variant_id IS NOT NULL THEN
      SELECT * INTO v_variant FROM public.product_variants v
      WHERE v.id = v_sub.substitute_variant_id
        AND v.product_id = v_sub.substitute_product_id;
      IF NOT FOUND OR v_variant.status <> 'active' THEN
        RAISE EXCEPTION 'substitute_variant_unavailable';
      END IF;
    END IF;
    IF _decision = 'applied'
       AND v_sub.preference = 'replace_similar' THEN
      SELECT * INTO v_original_product FROM public.products p
      WHERE p.id = v_sub.original_product_id;
      IF NOT FOUND
         OR v_product.category_slug
            <> v_original_product.category_slug THEN
        RAISE EXCEPTION 'substitute_not_equivalent';
      END IF;
    END IF;
    v_unit_cents := round(100 * CASE
      WHEN v_product.sale_mode = 'weight'
        THEN v_product.price_per_kg
      ELSE coalesce(v_variant.price, v_product.price) END)::integer;
    IF v_unit_cents IS NULL OR v_unit_cents < 0 THEN
      RAISE EXCEPTION 'substitute_price_unavailable';
    END IF;
    v_diff_cents := round(v_unit_cents * v_sub.substitute_qty)
      ::integer - v_sub.original_subtotal_cents;
    IF _decision = 'applied' THEN
      v_available := public.stock_available(
        v_sub.substitute_product_id, v_sub.substitute_variant_id);
      IF v_available IS NOT NULL
         AND v_available < v_sub.substitute_qty THEN
        RAISE EXCEPTION 'substitute_out_of_stock'
          USING DETAIL = 'available ' || v_available
                         || ', needed ' || v_sub.substitute_qty;
      END IF;
    END IF;
  END IF;

  -- Cliente aprovou um diff; outro diff exige nova aprovação.
  IF v_sub.preference = 'contact_me'
     AND _decision IN ('applied', 'removed')
     AND v_diff_cents <> v_sub.price_diff_cents THEN
    RAISE EXCEPTION 'price_diff_changed_requires_reapproval'
      USING DETAIL = 'approved ' || v_sub.price_diff_cents
                     || ', current ' || v_diff_cents;
  END IF;

  v_final := _decision IN ('applied', 'removed', 'rejected');
  IF _decision IN ('applied', 'removed')
     AND v_diff_cents <> 0
     AND NOT coalesce(_financial_approved, false) THEN
    RAISE EXCEPTION 'financial_approval_required'
      USING DETAIL = 'price_diff_cents ' || v_diff_cents;
  END IF;

  -- 0034: decisão final mexe em dinheiro e estoque na MESMA
  -- transação. Diff aprovado entra em subtotal/total (centavos,
  -- nunca negativo: total/subtotal abaixo de zero é erro, nada
  -- aplica). Estoque: devolve ao físico o original faltante (já
  -- baixado no checkout) e baixa o substituto; tracking unknown
  -- não inventa físico (movement registrado com unknown_stock,
  -- como no checkout/cancelamento). Chaves idempotentes por
  -- substituição: replay não movimenta de novo.
  IF _decision IN ('applied', 'removed') THEN
    v_new_subtotal_cents := round(v_order.subtotal * 100)::integer
      + v_diff_cents;
    v_new_total_cents := round(v_order.total * 100)::integer
      + v_diff_cents;
    IF v_new_subtotal_cents < 0 OR v_new_total_cents < 0 THEN
      RAISE EXCEPTION 'substitution_total_negative'
        USING DETAIL = 'subtotal_cents ' || v_new_subtotal_cents
                       || ', total_cents ' || v_new_total_cents;
    END IF;

    -- Trava os saldos afetados em ordem canônica (anti-deadlock).
    FOR v_move IN
      SELECT pid, vid FROM (
        SELECT v_sub.original_product_id AS pid,
               v_sub.original_variant_id AS vid
        UNION
        SELECT v_sub.substitute_product_id, v_sub.substitute_variant_id
        WHERE _decision = 'applied'
          AND v_sub.substitute_product_id IS NOT NULL
      ) t ORDER BY pid, coalesce(vid, '')
    LOOP
      PERFORM public.ensure_inventory_balance(v_move.pid, v_move.vid);
    END LOOP;
    PERFORM 1 FROM public.inventory_balances bal
    WHERE (bal.product_id = v_sub.original_product_id
           AND coalesce(bal.variant_id, '')
               = coalesce(v_sub.original_variant_id, ''))
       OR (_decision = 'applied'
           AND bal.product_id = v_sub.substitute_product_id
           AND coalesce(bal.variant_id, '')
               = coalesce(v_sub.substitute_variant_id, ''))
    ORDER BY bal.product_id, coalesce(bal.variant_id, '') FOR UPDATE;

    FOR v_move IN
      SELECT * FROM (VALUES
        (v_sub.original_product_id, v_sub.original_variant_id,
         v_sub.original_qty, 'return',
         'substitution:' || v_sub.id || ':original-return'),
        (v_sub.substitute_product_id, v_sub.substitute_variant_id,
         CASE WHEN _decision = 'applied'
              THEN -v_sub.substitute_qty END, 'sale',
         'substitution:' || v_sub.id || ':substitute-sale')
      ) AS m(pid, vid, delta, mtype, idem)
      WHERE m.pid IS NOT NULL AND m.delta IS NOT NULL AND m.delta <> 0
      ORDER BY m.pid, coalesce(m.vid, '')
    LOOP
      IF EXISTS (SELECT 1 FROM public.stock_movements
                 WHERE idempotency_key = v_move.idem) THEN
        CONTINUE;
      END IF;
      SELECT * INTO v_balance FROM public.inventory_balances
      WHERE product_id = v_move.pid
        AND coalesce(variant_id, '') = coalesce(v_move.vid, '')
      FOR UPDATE;
      IF NOT FOUND THEN CONTINUE; END IF;
      v_unknown := public.stock_is_unknown(
        v_move.pid, v_move.vid, v_balance.physical_qty);
      IF NOT v_unknown THEN
        IF v_balance.physical_qty + v_move.delta < 0 THEN
          RAISE EXCEPTION 'substitute_out_of_stock'
            USING DETAIL = 'physical ' || v_balance.physical_qty
                           || ', delta ' || v_move.delta;
        END IF;
        UPDATE public.inventory_balances
        SET physical_qty = physical_qty + v_move.delta
        WHERE id = v_balance.id
        RETURNING * INTO v_balance;
      END IF;
      PERFORM public.record_stock_movement(
        v_move.pid, v_move.vid, v_balance.store_id, v_move.mtype,
        v_move.delta, 0, 0, v_balance.physical_qty,
        v_balance.reserved_qty, v_balance.blocked_qty,
        'Substituição no pedido ' || v_order.order_number,
        'system', auth.uid(), v_order.id, v_sub.item_id,
        NULL, NULL, NULL, v_move.idem,
        jsonb_build_object('substitution_id', v_sub.id,
          'decision', _decision, 'unknown_stock', v_unknown));
      PERFORM public.sync_stock_cache(
        v_move.pid, v_move.vid, v_balance.physical_qty);
    END LOOP;

    -- Itens da reserva consumida acompanham a troca: sem isso, um
    -- cancelamento posterior devolveria o original de novo e nunca
    -- o substituto. Sem reserva (pedido legado) nada é inventado.
    SELECT ri.* INTO v_res_item
    FROM public.stock_reservation_items ri
    JOIN public.stock_reservations r ON r.id = ri.reservation_id
    WHERE r.order_id = v_order.id AND r.status = 'consumed'
      AND ri.product_id = v_sub.original_product_id
      AND coalesce(ri.variant_id, '')
          = coalesce(v_sub.original_variant_id, '')
      AND ri.qty >= v_sub.original_qty
    ORDER BY r.created_at, ri.id
    LIMIT 1
    FOR UPDATE OF ri;
    IF FOUND THEN
      v_reservation_id := v_res_item.reservation_id;
      IF v_res_item.qty = v_sub.original_qty THEN
        DELETE FROM public.stock_reservation_items
        WHERE id = v_res_item.id;
      ELSE
        UPDATE public.stock_reservation_items
        SET qty = qty - v_sub.original_qty
        WHERE id = v_res_item.id;
      END IF;
      IF _decision = 'applied'
         AND v_sub.substitute_product_id IS NOT NULL THEN
        INSERT INTO public.stock_reservation_items
          (reservation_id, product_id, variant_id, qty, unit)
        VALUES (v_reservation_id, v_sub.substitute_product_id,
                v_sub.substitute_variant_id, v_sub.substitute_qty,
                v_res_item.unit)
        ON CONFLICT (reservation_id, product_id,
                     (coalesce(variant_id, '')))
        DO UPDATE SET qty = public.stock_reservation_items.qty
                            + EXCLUDED.qty;
      END IF;
    END IF;
  END IF;

  UPDATE public.order_substitutions SET
    status = _decision,
    price_diff_cents = CASE WHEN _decision = 'rejected'
      THEN price_diff_cents ELSE v_diff_cents END,
    substitute_unit_price_cents = CASE
      WHEN _decision IN ('approved', 'applied') THEN v_unit_cents
      ELSE substitute_unit_price_cents END,
    financial_approved_by = CASE
      WHEN _decision IN ('applied', 'removed')
           AND v_diff_cents <> 0
           AND coalesce(_financial_approved, false)
        THEN auth.uid() ELSE financial_approved_by END,
    financial_approved_at = CASE
      WHEN _decision IN ('applied', 'removed')
           AND v_diff_cents <> 0
           AND coalesce(_financial_approved, false)
        THEN now() ELSE financial_approved_at END,
    decided_by = auth.uid(),
    decided_at = now(),
    decision_source = _decision_source,
    approved_action = v_approved_action,
    decision_reason = coalesce(v_reason, decision_reason)
  WHERE id = v_sub.id
  RETURNING * INTO v_sub;

  v_from := v_order.operational_status;
  IF _decision IN ('applied', 'removed') THEN
    -- 0034: total/subtotal ajustados; volta p/ picking se era a
    -- última substituição aberta. ops_version sobe (dinheiro mudou).
    UPDATE public.orders SET
      subtotal = v_new_subtotal_cents / 100.0,
      total = v_new_total_cents / 100.0,
      operational_status = CASE
        WHEN v_order.operational_status = 'awaiting_substitution'
             AND NOT EXISTS (SELECT 1 FROM public.order_substitutions s
                             WHERE s.order_id = v_order.id
                               AND s.status IN ('pending', 'approved'))
        THEN 'picking' ELSE operational_status END,
      picking_started_at = CASE
        WHEN v_order.operational_status = 'awaiting_substitution'
        THEN coalesce(picking_started_at, now())
        ELSE picking_started_at END,
      ops_version = ops_version + 1
    WHERE id = v_order.id
    RETURNING * INTO v_order;
  ELSIF v_final
     AND v_order.operational_status = 'awaiting_substitution'
     AND NOT EXISTS (SELECT 1 FROM public.order_substitutions s
                     WHERE s.order_id = v_order.id
                       AND s.status IN ('pending', 'approved')) THEN
    UPDATE public.orders SET
      operational_status = 'picking',
      picking_started_at = coalesce(picking_started_at, now()),
      ops_version = ops_version + 1
    WHERE id = v_order.id
    RETURNING * INTO v_order;
  END IF;

  PERFORM public.order_ops_insert_event(
    v_order.id, 'order.substitution_decided',
    v_from, v_order.operational_status, auth.uid(), v_reason,
    jsonb_build_object(
      'substitution_id', v_sub.id,
      'item_id', v_sub.item_id,
      'preference', v_sub.preference,
      'decision', _decision,
      'decision_source', _decision_source,
      'approved_action', v_sub.approved_action,
      'price_diff_cents', v_sub.price_diff_cents,
      'financial_approved',
        coalesce(_financial_approved, false)
        AND _decision IN ('applied', 'removed'),
      'substitute_stock_unknown',
        _decision = 'applied' AND v_available IS NULL,
      'ops_version', v_order.ops_version));

  RETURN jsonb_build_object('ok', true,
    'substitution_id', v_sub.id,
    'order_id', v_sub.order_id, 'item_id', v_sub.item_id,
    'status', v_sub.status, 'preference', v_sub.preference,
    'decision_source', v_sub.decision_source,
    'approved_action', v_sub.approved_action,
    'price_diff_cents', v_sub.price_diff_cents,
    'requires_financial_approval',
      v_sub.requires_financial_approval,
    'financial_action_required',
      _decision IN ('applied', 'removed')
      AND v_sub.price_diff_cents <> 0,
    'operational_status', v_order.operational_status,
    'ops_version', v_order.ops_version,
    'subtotal', v_order.subtotal,
    'total', v_order.total,
    'total_changed', _decision IN ('applied', 'removed')
                     AND v_diff_cents <> 0);
END $$;
REVOKE ALL ON FUNCTION public.admin_decide_substitution(
  uuid, text, text, text, boolean, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_decide_substitution(
  uuid, text, text, text, boolean, text) TO authenticated, service_role;


-- ---------------------------------------------------------------------------
-- 2) register_order_item_actual_weight (0008): gate de status,
-- estoque pela diferença de peso, idempotente.
-- Gate: só antes de checked (received/awaiting_payment/confirmed/
-- picking/awaiting_substitution) e sem transação capturada — peso
-- não muda depois da conferência nem com dinheiro já capturado.
-- Retry com o mesmo peso já aprovado é duplicate sem efeito (mesmo
-- se o pedido já avançou). Estoque: delta kg = (novo - base) *
-- quantity / 1000, base = peso aprovado anterior ou estimado (foi o
-- estimado que baixou no checkout); unknown não inventa físico.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.register_order_item_actual_weight(
  _item_id uuid, _actual_grams integer, _approved boolean DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  item public.order_items%ROWTYPE;
  ord public.orders%ROWTYPE;
  tol numeric; diff_pct numeric; new_subtotal numeric; delta numeric;
  base_grams integer; delta_kg numeric;
  bal public.inventory_balances; v_unknown boolean; idem text;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF _actual_grams IS NULL OR _actual_grams <= 0 THEN RAISE EXCEPTION 'invalid_weight'; END IF;
  SELECT * INTO item FROM public.order_items WHERE id=_item_id FOR UPDATE;
  IF NOT FOUND OR item.sale_mode <> 'weight' OR item.estimated_grams IS NULL THEN RAISE EXCEPTION 'weight_item_not_found'; END IF;
  SELECT * INTO ord FROM public.orders WHERE id=item.order_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'order_not_found'; END IF;
  -- Retry idempotente do peso já aprovado: sem re-ajustar total/estoque.
  IF item.weight_approval_status = 'approved'
     AND item.actual_grams = _actual_grams
     AND _approved IS NOT FALSE THEN
    RETURN jsonb_build_object('ok',true,'status','approved',
      'duplicate',true,'subtotal',item.subtotal,'delta',0);
  END IF;
  IF ord.operational_status NOT IN (
       'received','awaiting_payment','confirmed','picking',
       'awaiting_substitution')
     OR EXISTS (SELECT 1 FROM public.payment_transactions tx
                WHERE tx.order_id = ord.id
                  AND tx.status IN ('authorized','paid',
                    'partially_refunded','refunded','disputed')) THEN
    RAISE EXCEPTION 'weight_registration_closed:%',
      ord.operational_status;
  END IF;
  SELECT coalesce(weight_tolerance_percent,0) INTO tol FROM public.products WHERE id=item.product_id;
  diff_pct := abs(_actual_grams-item.estimated_grams)*100.0/item.estimated_grams;
  IF _approved IS NULL AND diff_pct > coalesce(tol,0) THEN
    UPDATE public.order_items SET actual_grams=_actual_grams, weight_approval_status='pending' WHERE id=_item_id;
    RETURN jsonb_build_object('ok',false,'error','approval_required','diff_percent',diff_pct,'tolerance_percent',coalesce(tol,0));
  END IF;
  IF _approved IS FALSE THEN
    UPDATE public.order_items SET actual_grams=_actual_grams, weight_approval_status='rejected', approved_at=now() WHERE id=_item_id;
    RETURN jsonb_build_object('ok',true,'status','rejected','diff_percent',diff_pct);
  END IF;
  new_subtotal := round(item.unit_price * _actual_grams / item.estimated_grams, 2);
  delta := new_subtotal - item.subtotal;
  IF ord.subtotal + delta < 0 OR ord.total + delta < 0 THEN
    RAISE EXCEPTION 'weight_total_negative';
  END IF;
  -- Estoque pela diferença de peso (só tracking conhecido).
  base_grams := CASE WHEN item.weight_approval_status = 'approved'
                          AND item.actual_grams IS NOT NULL
                     THEN item.actual_grams ELSE item.estimated_grams END;
  delta_kg := round((_actual_grams - base_grams)::numeric
                    * item.quantity / 1000.0, 3);
  IF delta_kg <> 0 THEN
    idem := 'weight-adjust:' || item.id || ':' || base_grams
            || '->' || _actual_grams;
    IF NOT EXISTS (SELECT 1 FROM public.stock_movements
                   WHERE idempotency_key = idem) THEN
      PERFORM public.ensure_inventory_balance(item.product_id, item.variant_id);
      SELECT * INTO bal FROM public.inventory_balances
      WHERE product_id = item.product_id
        AND coalesce(variant_id,'') = coalesce(item.variant_id,'')
      FOR UPDATE;
      IF FOUND THEN
        v_unknown := public.stock_is_unknown(
          item.product_id, item.variant_id, bal.physical_qty);
        IF NOT v_unknown THEN
          IF bal.physical_qty - delta_kg < 0 THEN
            RAISE EXCEPTION 'insufficient_stock_for_weight'
              USING DETAIL = 'physical ' || bal.physical_qty
                             || ', delta_kg ' || delta_kg;
          END IF;
          UPDATE public.inventory_balances
          SET physical_qty = physical_qty - delta_kg
          WHERE id = bal.id RETURNING * INTO bal;
        END IF;
        PERFORM public.record_stock_movement(
          item.product_id, item.variant_id, bal.store_id, 'adjustment',
          -delta_kg, 0, 0, bal.physical_qty, bal.reserved_qty,
          bal.blocked_qty,
          'Peso real do pedido ' || ord.order_number,
          'system', auth.uid(), ord.id, item.id,
          NULL, NULL, NULL, idem,
          jsonb_build_object('base_grams', base_grams,
            'actual_grams', _actual_grams, 'unknown_stock', v_unknown));
        PERFORM public.sync_stock_cache(
          item.product_id, item.variant_id, bal.physical_qty);
      END IF;
    END IF;
  END IF;
  UPDATE public.order_items SET actual_grams=_actual_grams, subtotal=new_subtotal,
    weight_approval_status='approved', approved_at=now() WHERE id=_item_id;
  UPDATE public.orders SET subtotal=subtotal+delta, total=total+delta WHERE id=item.order_id;
  RETURN jsonb_build_object('ok',true,'status','approved','duplicate',false,'diff_percent',diff_pct,'subtotal',new_subtotal,'delta',delta);
END $$;
REVOKE EXECUTE ON FUNCTION public.register_order_item_actual_weight(uuid,integer,boolean) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.register_order_item_actual_weight(uuid,integer,boolean) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 3+10) record_payment_event (0015): replay de rejeitado transitório +
-- reversão proporcional de fidelidade no estorno confirmado.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_payment_event(
  _provider text, _provider_event_id text, _event_type text,
  _provider_charge_id text, _signature_valid boolean,
  _payload_hash text, _sanitized_payload jsonb,
  _reported_status text, _amount_cents integer,
  _fee_cents integer DEFAULT NULL,
  _provider_refund_id text DEFAULT NULL,
  _refund_amount_cents integer DEFAULT NULL,
  _occurred_at timestamptz DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  existing public.payment_events;
  tx public.payment_transactions;
  ord public.orders;
  evt public.payment_events;
  payload jsonb := coalesce(_sanitized_payload, '{}'::jsonb);
  payload_forbidden boolean;
  new_refunded integer;
  refund_row public.payment_refunds;
  before_status text;
  refund_increment integer;
BEGIN
  IF _provider IS NULL OR _provider !~ '^[a-z][a-z0-9_-]{1,63}$'
     OR nullif(trim(coalesce(_provider_event_id, '')), '') IS NULL
     OR char_length(_provider_event_id) > 200
     OR _event_type IS NULL
     OR _event_type !~ '^[a-z0-9][a-z0-9_.-]{0,119}$'
     OR _signature_valid IS NULL
     OR _payload_hash IS NULL OR _payload_hash !~ '^[0-9a-f]{64}$'
     OR jsonb_typeof(payload) <> 'object'
     OR (_reported_status IS NOT NULL AND _reported_status NOT IN (
          'pending', 'processing', 'authorized', 'paid', 'failed',
          'expired', 'cancelled', 'partially_refunded', 'refunded',
          'disputed'))
     OR (_amount_cents IS NOT NULL AND _amount_cents < 0)
     OR (_fee_cents IS NOT NULL AND _fee_cents < 0)
     OR (_refund_amount_cents IS NOT NULL AND _refund_amount_cents < 0) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_payment_event');
  END IF;
  payload_forbidden := public.payment_jsonb_has_forbidden_keys(payload);
  IF payload_forbidden THEN
    -- Payload com chave de segredo/cartão nunca é gravado: fica só o
    -- hash e o evento rejeitado.
    payload := '{}'::jsonb;
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('payment-event:' || _provider || ':' || _provider_event_id));
  SELECT * INTO existing FROM public.payment_events
  WHERE provider = _provider AND provider_event_id = _provider_event_id
  FOR UPDATE;
  -- 0034: rejeitado transitório não envenena o event_id. A tentativa
  -- anterior fica na auditoria; a linha sai e o replay (agora válido:
  -- cobrança criada, assinatura ok, valor corrigido) reprocessa do
  -- zero. Processado/out_of_order continuam duplicate sem efeito.
  IF FOUND AND existing.processing_status = 'rejected'
     AND existing.rejection_reason IN (
       'unknown_charge', 'invalid_signature', 'amount_mismatch') THEN
    PERFORM public.payment_audit_insert(
      NULL, 'webhook', 'payment.event.reprocessed', 'event',
      existing.id, existing.order_id, existing.transaction_id,
      'rejected', 'reprocessing', _amount_cents,
      jsonb_build_object('reason', existing.rejection_reason,
        'provider', _provider,
        'previous_payload_hash', existing.payload_hash));
    DELETE FROM public.payment_events WHERE id = existing.id;
    existing := NULL;
  END IF;
  IF existing.id IS NOT NULL THEN
    UPDATE public.payment_events
    SET duplicate_count = duplicate_count + 1
    WHERE id = existing.id
    RETURNING * INTO existing;
    IF existing.payload_hash <> _payload_hash THEN
      PERFORM public.payment_reconciliation_insert(
        _provider, existing.transaction_id, existing.order_id,
        _provider_charge_id, 'status_mismatch',
        existing.amount_cents, _amount_cents,
        existing.reported_status, _reported_status,
        'event-payload-mismatch:' || _provider || ':' || _provider_event_id,
        jsonb_build_object('event_id', existing.id));
      PERFORM public.payment_audit_insert(
        NULL, 'webhook', 'payment.event.payload_mismatch', 'event',
        existing.id, existing.order_id, existing.transaction_id,
        existing.processing_status, 'duplicate', _amount_cents, '{}'::jsonb);
      RETURN jsonb_build_object(
        'ok', true, 'duplicate', true, 'payload_mismatch', true,
        'event_id', existing.id,
        'processing_status', existing.processing_status,
        'transaction_id', existing.transaction_id);
    END IF;
    RETURN jsonb_build_object(
      'ok', true, 'duplicate', true, 'payload_mismatch', false,
      'event_id', existing.id,
      'processing_status', existing.processing_status,
      'transaction_id', existing.transaction_id,
      'duplicate_count', existing.duplicate_count);
  END IF;

  -- Assinatura inválida: registra a tentativa e recusa. Nada muda.
  IF NOT _signature_valid OR payload_forbidden THEN
    INSERT INTO public.payment_events (
      provider, provider_event_id, event_type, provider_charge_id,
      signature_valid, payload_hash, sanitized_payload, reported_status,
      amount_cents, processing_status, rejection_reason, occurred_at,
      processed_at)
    VALUES (
      _provider, _provider_event_id, _event_type, _provider_charge_id,
      _signature_valid, _payload_hash, payload, _reported_status,
      _amount_cents, 'rejected',
      CASE WHEN NOT _signature_valid THEN 'invalid_signature'
           ELSE 'forbidden_payload_keys' END,
      _occurred_at, now())
    RETURNING * INTO evt;
    PERFORM public.payment_audit_insert(
      NULL, 'webhook', 'payment.event.rejected', 'event', evt.id,
      NULL, NULL, NULL, 'rejected', _amount_cents,
      jsonb_build_object('reason', evt.rejection_reason,
                         'provider', _provider));
    RETURN jsonb_build_object(
      'ok', false, 'error', evt.rejection_reason, 'event_id', evt.id,
      'processing_status', 'rejected');
  END IF;

  IF nullif(trim(coalesce(_provider_charge_id, '')), '') IS NULL
     OR _reported_status IS NULL THEN
    INSERT INTO public.payment_events (
      provider, provider_event_id, event_type, provider_charge_id,
      signature_valid, payload_hash, sanitized_payload, reported_status,
      amount_cents, processing_status, rejection_reason, occurred_at,
      processed_at)
    VALUES (
      _provider, _provider_event_id, _event_type, _provider_charge_id,
      true, _payload_hash, payload, _reported_status, _amount_cents,
      'rejected', 'missing_charge_or_status', _occurred_at, now())
    RETURNING * INTO evt;
    RETURN jsonb_build_object(
      'ok', false, 'error', 'missing_charge_or_status',
      'event_id', evt.id, 'processing_status', 'rejected');
  END IF;

  SELECT * INTO tx FROM public.payment_transactions
  WHERE provider = _provider AND provider_charge_id = _provider_charge_id
  FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO public.payment_events (
      provider, provider_event_id, event_type, provider_charge_id,
      signature_valid, payload_hash, sanitized_payload, reported_status,
      amount_cents, processing_status, rejection_reason, occurred_at,
      processed_at)
    VALUES (
      _provider, _provider_event_id, _event_type, _provider_charge_id,
      true, _payload_hash, payload, _reported_status, _amount_cents,
      'rejected', 'unknown_charge', _occurred_at, now())
    RETURNING * INTO evt;
    PERFORM public.payment_reconciliation_insert(
      _provider, NULL, NULL, _provider_charge_id, 'missing_local',
      NULL, _amount_cents, NULL, _reported_status,
      'missing-local:' || _provider || ':' || _provider_event_id,
      jsonb_build_object('event_id', evt.id, 'event_type', _event_type));
    PERFORM public.payment_audit_insert(
      NULL, 'webhook', 'payment.event.rejected', 'event', evt.id,
      NULL, NULL, NULL, 'rejected', _amount_cents,
      jsonb_build_object('reason', 'unknown_charge',
                         'provider', _provider));
    RETURN jsonb_build_object(
      'ok', false, 'error', 'unknown_charge', 'event_id', evt.id,
      'processing_status', 'rejected');
  END IF;

  SELECT * INTO ord FROM public.orders WHERE id = tx.order_id;

  -- Valor reportado tem que ser o valor da cobrança: divergência é
  -- conciliação, nunca ajuste silencioso do valor local.
  IF _amount_cents IS NOT NULL AND _amount_cents <> tx.amount_cents THEN
    INSERT INTO public.payment_events (
      provider, provider_event_id, event_type, transaction_id, order_id,
      provider_charge_id, signature_valid, payload_hash,
      sanitized_payload, reported_status, amount_cents,
      processing_status, rejection_reason, occurred_at, processed_at)
    VALUES (
      _provider, _provider_event_id, _event_type, tx.id, tx.order_id,
      _provider_charge_id, true, _payload_hash, payload,
      _reported_status, _amount_cents, 'rejected', 'amount_mismatch',
      _occurred_at, now())
    RETURNING * INTO evt;
    PERFORM public.payment_reconciliation_insert(
      _provider, tx.id, tx.order_id, _provider_charge_id,
      'amount_mismatch', tx.amount_cents, _amount_cents,
      tx.status, _reported_status,
      'amount-mismatch:' || _provider || ':' || _provider_event_id,
      jsonb_build_object('event_id', evt.id));
    PERFORM public.payment_audit_insert(
      NULL, 'webhook', 'payment.event.rejected', 'event', evt.id,
      tx.order_id, tx.id, tx.status, 'rejected', _amount_cents,
      jsonb_build_object('reason', 'amount_mismatch'));
    RETURN jsonb_build_object(
      'ok', false, 'error', 'amount_mismatch', 'event_id', evt.id,
      'processing_status', 'rejected', 'transaction_id', tx.id,
      'transaction_status', tx.status);
  END IF;

  -- Estorno: total acumulado coerente com o status reportado.
  new_refunded := tx.refunded_cents;
  IF _reported_status IN ('partially_refunded', 'refunded') THEN
    new_refunded := coalesce(_refund_amount_cents,
      CASE WHEN _reported_status = 'refunded' THEN tx.amount_cents END);
    IF new_refunded IS NULL OR new_refunded <= 0
       OR new_refunded > tx.amount_cents
       OR (_reported_status = 'refunded'
           AND new_refunded <> tx.amount_cents)
       OR (_reported_status = 'partially_refunded'
           AND new_refunded >= tx.amount_cents) THEN
      INSERT INTO public.payment_events (
        provider, provider_event_id, event_type, transaction_id, order_id,
        provider_charge_id, signature_valid, payload_hash,
        sanitized_payload, reported_status, amount_cents,
        processing_status, rejection_reason, occurred_at, processed_at)
      VALUES (
        _provider, _provider_event_id, _event_type, tx.id, tx.order_id,
        _provider_charge_id, true, _payload_hash, payload,
        _reported_status, _amount_cents, 'rejected', 'invalid_refund',
        _occurred_at, now())
      RETURNING * INTO evt;
      PERFORM public.payment_reconciliation_insert(
        _provider, tx.id, tx.order_id, _provider_charge_id,
        'refund_mismatch', tx.refunded_cents, _refund_amount_cents,
        tx.status, _reported_status,
        'refund-mismatch:' || _provider || ':' || _provider_event_id,
        jsonb_build_object('event_id', evt.id));
      RETURN jsonb_build_object(
        'ok', false, 'error', 'invalid_refund', 'event_id', evt.id,
        'processing_status', 'rejected', 'transaction_id', tx.id,
        'transaction_status', tx.status);
    END IF;
    IF new_refunded < tx.refunded_cents THEN
      -- Acumulado menor que o já registrado = evento atrasado.
      INSERT INTO public.payment_events (
        provider, provider_event_id, event_type, transaction_id, order_id,
        provider_charge_id, signature_valid, payload_hash,
        sanitized_payload, reported_status, amount_cents,
        processing_status, rejection_reason, occurred_at, processed_at)
      VALUES (
        _provider, _provider_event_id, _event_type, tx.id, tx.order_id,
        _provider_charge_id, true, _payload_hash, payload,
        _reported_status, _amount_cents, 'rejected', 'out_of_order',
        _occurred_at, now())
      RETURNING * INTO evt;
      RETURN jsonb_build_object(
        'ok', true, 'ignored', true, 'reason', 'out_of_order',
        'event_id', evt.id, 'processing_status', 'rejected',
        'transaction_id', tx.id, 'transaction_status', tx.status);
    END IF;
  END IF;

  -- Mesmo status de novo (outro evento): processado, sem efeito.
  IF _reported_status = tx.status
     AND new_refunded = tx.refunded_cents THEN
    INSERT INTO public.payment_events (
      provider, provider_event_id, event_type, transaction_id, order_id,
      provider_charge_id, signature_valid, payload_hash,
      sanitized_payload, reported_status, amount_cents,
      processing_status, occurred_at, processed_at)
    VALUES (
      _provider, _provider_event_id, _event_type, tx.id, tx.order_id,
      _provider_charge_id, true, _payload_hash, payload,
      _reported_status, _amount_cents, 'processed', _occurred_at, now())
    RETURNING * INTO evt;
    RETURN jsonb_build_object(
      'ok', true, 'already_in_status', true, 'event_id', evt.id,
      'processing_status', 'processed', 'transaction_id', tx.id,
      'transaction_status', tx.status);
  END IF;

  -- Fora de ordem / transição impossível: ack, sem regredir.
  IF NOT public.payment_status_transition_ok(tx.status, _reported_status) THEN
    INSERT INTO public.payment_events (
      provider, provider_event_id, event_type, transaction_id, order_id,
      provider_charge_id, signature_valid, payload_hash,
      sanitized_payload, reported_status, amount_cents,
      processing_status, rejection_reason, occurred_at, processed_at)
    VALUES (
      _provider, _provider_event_id, _event_type, tx.id, tx.order_id,
      _provider_charge_id, true, _payload_hash, payload,
      _reported_status, _amount_cents, 'rejected', 'out_of_order',
      _occurred_at, now())
    RETURNING * INTO evt;
    PERFORM public.payment_audit_insert(
      NULL, 'webhook', 'payment.event.out_of_order', 'event', evt.id,
      tx.order_id, tx.id, tx.status, _reported_status, _amount_cents,
      jsonb_build_object('reason', 'out_of_order'));
    RETURN jsonb_build_object(
      'ok', true, 'ignored', true, 'reason', 'out_of_order',
      'event_id', evt.id, 'processing_status', 'rejected',
      'transaction_id', tx.id, 'transaction_status', tx.status);
  END IF;

  -- Taxa: aceita na captura; divergência depois de pago é conciliação.
  IF _fee_cents IS NOT NULL AND _fee_cents > tx.amount_cents THEN
    INSERT INTO public.payment_events (
      provider, provider_event_id, event_type, transaction_id, order_id,
      provider_charge_id, signature_valid, payload_hash,
      sanitized_payload, reported_status, amount_cents,
      processing_status, rejection_reason, occurred_at, processed_at)
    VALUES (
      _provider, _provider_event_id, _event_type, tx.id, tx.order_id,
      _provider_charge_id, true, _payload_hash, payload,
      _reported_status, _amount_cents, 'rejected', 'invalid_fee',
      _occurred_at, now())
    RETURNING * INTO evt;
    RETURN jsonb_build_object(
      'ok', false, 'error', 'invalid_fee', 'event_id', evt.id,
      'processing_status', 'rejected', 'transaction_id', tx.id,
      'transaction_status', tx.status);
  END IF;
  IF _fee_cents IS NOT NULL AND _fee_cents <> tx.fee_cents
     AND tx.status IN ('paid', 'partially_refunded', 'refunded',
                       'disputed') THEN
    PERFORM public.payment_reconciliation_insert(
      _provider, tx.id, tx.order_id, _provider_charge_id, 'fee_mismatch',
      tx.fee_cents, _fee_cents, tx.status, _reported_status,
      'fee-mismatch:' || _provider || ':' || _provider_event_id,
      jsonb_build_object('event_type', _event_type));
  END IF;

  before_status := tx.status;
  refund_increment := new_refunded - tx.refunded_cents;
  INSERT INTO public.payment_events (
    provider, provider_event_id, event_type, transaction_id, order_id,
    provider_charge_id, signature_valid, payload_hash,
    sanitized_payload, reported_status, amount_cents,
    processing_status, occurred_at, processed_at)
  VALUES (
    _provider, _provider_event_id, _event_type, tx.id, tx.order_id,
    _provider_charge_id, true, _payload_hash, payload,
    _reported_status, _amount_cents, 'processed', _occurred_at, now())
  RETURNING * INTO evt;

  UPDATE public.payment_transactions SET
    status = _reported_status,
    refunded_cents = new_refunded,
    fee_cents = CASE
      WHEN _fee_cents IS NOT NULL
           AND tx.status NOT IN ('paid', 'partially_refunded',
                                 'refunded', 'disputed')
      THEN _fee_cents ELSE fee_cents END,
    net_cents = amount_cents - CASE
      WHEN _fee_cents IS NOT NULL
           AND tx.status NOT IN ('paid', 'partially_refunded',
                                 'refunded', 'disputed')
      THEN _fee_cents ELSE fee_cents END,
    authorized_at = CASE WHEN _reported_status = 'authorized'
      THEN coalesce(authorized_at, _occurred_at, now())
      ELSE authorized_at END,
    paid_at = CASE WHEN _reported_status IN (
        'paid', 'partially_refunded', 'disputed')
      THEN coalesce(paid_at, _occurred_at, now()) ELSE paid_at END,
    failure_code = CASE WHEN _reported_status IN (
        'failed', 'expired', 'cancelled')
      THEN coalesce(failure_code, _reported_status) ELSE failure_code END
  WHERE id = tx.id
  RETURNING * INTO tx;

  -- Estorno confirmado fecha a linha de estorno correspondente (ou cria
  -- a do estorno iniciado pelo provedor, idempotente pelo evento).
  IF _reported_status IN ('partially_refunded', 'refunded')
     AND new_refunded > 0 THEN
    SELECT * INTO refund_row FROM public.payment_refunds
    WHERE transaction_id = tx.id
      AND ((_provider_refund_id IS NOT NULL
            AND provider = _provider
            AND provider_refund_id = _provider_refund_id)
           OR (_provider_refund_id IS NULL
               AND status IN ('requested', 'processing')
               AND amount_cents = refund_increment))
    ORDER BY created_at
    LIMIT 1
    FOR UPDATE;
    IF FOUND THEN
      UPDATE public.payment_refunds SET
        status = 'succeeded', processed_at = coalesce(processed_at, now()),
        provider = coalesce(provider, _provider),
        provider_refund_id = coalesce(provider_refund_id,
                                      _provider_refund_id)
      WHERE id = refund_row.id;
    ELSE
      INSERT INTO public.payment_refunds (
        transaction_id, order_id, provider, provider_refund_id,
        idempotency_key, amount_cents, reason, status, sandbox,
        processed_at)
      VALUES (
        tx.id, tx.order_id, _provider, _provider_refund_id,
        'webhook:' || _provider || ':' || _provider_event_id,
        new_refunded, 'other', 'succeeded', tx.sandbox, now())
      ON CONFLICT (idempotency_key) DO NOTHING;
    END IF;
  END IF;

  -- 0034: estorno confirmado reverte fidelidade proporcionalmente
  -- (fração acumulada; a função da 0023 é idempotente por fração).
  IF _reported_status IN ('partially_refunded', 'refunded')
     AND tx.amount_cents > 0 AND new_refunded > 0
     AND to_regprocedure(
       'public.loyalty_reverse_order_points(uuid,numeric,text)')
       IS NOT NULL THEN
    PERFORM public.loyalty_reverse_order_points(
      tx.order_id, new_refunded::numeric / tx.amount_cents,
      'payment_refund');
  END IF;

  -- Dinheiro capturado de pedido cancelado é fato financeiro + alerta
  -- de conciliação (candidato a estorno), nunca some em silêncio.
  IF ord.status = 'cancelled'
     AND _reported_status IN ('authorized', 'paid') THEN
    PERFORM public.payment_reconciliation_insert(
      _provider, tx.id, tx.order_id, _provider_charge_id,
      'paid_for_cancelled_order', tx.amount_cents, _amount_cents,
      tx.status, _reported_status,
      'paid-cancelled:' || _provider || ':' || _provider_event_id,
      jsonb_build_object('event_id', evt.id,
                         'order_status', ord.status));
  END IF;

  PERFORM public.payment_audit_insert(
    NULL, 'webhook', 'payment.event.processed', 'transaction', tx.id,
    tx.order_id, tx.id, before_status, tx.status,
    tx.amount_cents,
    jsonb_build_object('event_id', evt.id, 'event_type', _event_type,
                       'provider', _provider,
                       'refunded_cents', tx.refunded_cents));
  RETURN jsonb_build_object(
    'ok', true, 'event_id', evt.id, 'processing_status', 'processed',
    'transaction_id', tx.id, 'order_id', tx.order_id,
    'transaction_status', tx.status,
    'amount_cents', tx.amount_cents, 'fee_cents', tx.fee_cents,
    'net_cents', tx.net_cents, 'refunded_cents', tx.refunded_cents,
    'paid_at', tx.paid_at);
END $$;
REVOKE ALL ON FUNCTION public.record_payment_event(
  text, text, text, text, boolean, text, jsonb, text, integer, integer,
  text, integer, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_payment_event(
  text, text, text, text, boolean, text, jsonb, text, integer, integer,
  text, integer, timestamptz)
  TO service_role;


-- ---------------------------------------------------------------------------
-- 8b) Transação de total zero é registro coerente de "pago" (pedido
-- 100% desconto): amount_cents passa a aceitar 0. Negativo continua
-- barrado; net/fee/refunded já aceitam 0.
-- ---------------------------------------------------------------------------
DO $$ DECLARE c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.payment_transactions'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ~ 'amount_cents > 0'
  LOOP
    EXECUTE format(
      'ALTER TABLE public.payment_transactions DROP CONSTRAINT %I',
      c.conname);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conrelid = 'public.payment_transactions'::regclass
                   AND conname = 'payment_transactions_amount_nonneg') THEN
    ALTER TABLE public.payment_transactions
      ADD CONSTRAINT payment_transactions_amount_nonneg
      CHECK (amount_cents >= 0);
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 8b) manual_confirm_presencial (0015): total zero, método habilitado,
-- gate cancelado/reembolsado.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.manual_confirm_presencial(
  _order_id uuid, _actor_id uuid, _method text, _idempotency_key text,
  _received_amount_cents integer DEFAULT NULL,
  _change_for_cents integer DEFAULT NULL,
  _note text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  ord public.orders;
  tx public.payment_transactions;
  amount integer;
  change_for integer;
  method_enabled boolean;
BEGIN
  IF _order_id IS NULL OR _actor_id IS NULL
     OR _method IS NULL
     OR _method NOT IN ('cash', 'card_on_delivery', 'pix')
     OR _idempotency_key IS NULL
     OR char_length(_idempotency_key) NOT BETWEEN 8 AND 200
     OR (_received_amount_cents IS NOT NULL
         AND _received_amount_cents < 0)
     OR (_change_for_cents IS NOT NULL AND _change_for_cents < 0)
     OR char_length(coalesce(_note, '')) > 500
     OR coalesce(_note, '') ~ '[0-9]{13,}' THEN
    RETURN jsonb_build_object(
      'ok', false, 'error', 'invalid_manual_confirmation');
  END IF;
  IF NOT public.has_role(_actor_id, 'admin') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'forbidden');
  END IF;
  IF _change_for_cents IS NOT NULL AND _method <> 'cash' THEN
    RETURN jsonb_build_object(
      'ok', false, 'error', 'change_only_for_cash');
  END IF;
  IF _received_amount_cents IS NOT NULL AND _change_for_cents IS NOT NULL
     AND _received_amount_cents <> _change_for_cents THEN
    RETURN jsonb_build_object(
      'ok', false, 'error', 'received_change_mismatch');
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('manual-confirm-presencial:' || _order_id::text));
  SELECT * INTO ord FROM public.orders WHERE id = _order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'order_not_found');
  END IF;
  -- 0034: cancelado/reembolsado não confirma; entregue pode.
  IF ord.status = 'cancelled'
     OR ord.operational_status = 'cancelled' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'order_cancelled');
  END IF;
  IF EXISTS (SELECT 1 FROM public.payment_transactions tx0
             WHERE tx0.order_id = _order_id
               AND tx0.status = 'refunded') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'order_refunded');
  END IF;
  -- 0034: método precisa estar habilitado na config (linha da loja
  -- manda sobre a global; sem linha = desabilitado).
  SELECT c.enabled INTO method_enabled
  FROM public.payment_methods_config c
  WHERE c.method = _method AND c.channel = 'presencial'
    AND (c.store_id = ord.store_id OR c.store_id IS NULL)
  ORDER BY (c.store_id IS NOT NULL) DESC
  LIMIT 1;
  IF NOT coalesce(method_enabled, false) THEN
    RETURN jsonb_build_object(
      'ok', false, 'error', 'payment_method_disabled');
  END IF;
  IF ord.fulfillment_type NOT IN ('delivery', 'pickup') THEN
    RETURN jsonb_build_object(
      'ok', false, 'error', 'invalid_fulfillment');
  END IF;
  amount := round(ord.total * 100)::integer;
  -- 0034: total zero (100% desconto) confirma como pago com
  -- transação de 0; só total negativo é inválido.
  IF amount < 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_order_total');
  END IF;
  IF _method = 'cash' AND _received_amount_cents IS NOT NULL
     AND _received_amount_cents < amount THEN
    RETURN jsonb_build_object(
      'ok', false, 'error', 'received_below_total',
      'amount_cents', amount);
  END IF;
  IF _method <> 'cash' AND _received_amount_cents IS NOT NULL
     AND _received_amount_cents <> amount THEN
    RETURN jsonb_build_object(
      'ok', false, 'error', 'received_mismatch',
      'amount_cents', amount);
  END IF;
  change_for := CASE
    WHEN _method = 'cash' THEN coalesce(
      _change_for_cents,
      CASE WHEN _received_amount_cents > amount
           THEN _received_amount_cents END)
  END;
  IF change_for IS NOT NULL AND change_for < amount THEN
    RETURN jsonb_build_object(
      'ok', false, 'error', 'change_below_total',
      'amount_cents', amount);
  END IF;

  -- Replay da mesma confirmação: devolve a transação, sem duplicar.
  SELECT * INTO tx FROM public.payment_transactions
  WHERE idempotency_key = _idempotency_key
  FOR UPDATE;
  IF FOUND THEN
    IF tx.order_id <> _order_id OR tx.channel <> 'presencial' THEN
      RETURN jsonb_build_object(
        'ok', false, 'error', 'idempotency_conflict');
    END IF;
    IF tx.status = 'paid' THEN
      RETURN jsonb_build_object(
        'ok', true, 'duplicate', true, 'transaction_id', tx.id,
        'order_id', tx.order_id, 'transaction_status', tx.status,
        'amount_cents', tx.amount_cents, 'paid_at', tx.paid_at);
    END IF;
  END IF;

  -- Pedido já capturado (presencial ou online): nunca cobra de novo.
  SELECT * INTO tx FROM public.payment_transactions
  WHERE order_id = _order_id
    AND status IN ('authorized', 'paid', 'partially_refunded',
                   'refunded', 'disputed')
  ORDER BY created_at
  LIMIT 1
  FOR UPDATE;
  IF FOUND THEN
    IF tx.channel = 'presencial' AND tx.status = 'paid' THEN
      RETURN jsonb_build_object(
        'ok', true, 'duplicate', true, 'transaction_id', tx.id,
        'order_id', tx.order_id, 'transaction_status', tx.status,
        'amount_cents', tx.amount_cents, 'paid_at', tx.paid_at);
    END IF;
    RETURN jsonb_build_object(
      'ok', false, 'error', 'order_already_paid',
      'transaction_id', tx.id, 'transaction_status', tx.status);
  END IF;

  -- Cobrança online pendente pode capturar a qualquer momento:
  -- confirmar presencial por cima criaria cobrança dupla.
  IF EXISTS (SELECT 1 FROM public.payment_transactions
             WHERE order_id = _order_id AND channel = 'online'
               AND status IN ('pending', 'processing')) THEN
    RETURN jsonb_build_object(
      'ok', false, 'error', 'online_payment_pending');
  END IF;

  -- Transação presencial pendente do mesmo método é confirmada; sem
  -- ela, nasce paga (fluxo atual: pedido sem transação prévia).
  SELECT * INTO tx FROM public.payment_transactions
  WHERE order_id = _order_id AND channel = 'presencial'
    AND method = _method AND status IN ('pending', 'processing')
  ORDER BY created_at DESC
  LIMIT 1
  FOR UPDATE;
  IF FOUND THEN
    IF tx.amount_cents <> amount THEN
      RETURN jsonb_build_object(
        'ok', false, 'error', 'amount_mismatch',
        'transaction_id', tx.id, 'amount_cents', tx.amount_cents,
        'order_total_cents', amount);
    END IF;
    UPDATE public.payment_transactions SET
      status = 'paid', paid_at = now(),
      change_for_cents = coalesce(change_for, change_for_cents),
      fee_cents = 0, net_cents = amount_cents
    WHERE id = tx.id
    RETURNING * INTO tx;
  ELSE
    INSERT INTO public.payment_transactions (
      order_id, store_id, method, channel, status, amount_cents,
      fee_cents, net_cents, idempotency_key, change_for_cents,
      sandbox, paid_at)
    VALUES (
      _order_id, ord.store_id, _method, 'presencial', 'paid', amount,
      0, amount, _idempotency_key, change_for, false, now())
    RETURNING * INTO tx;
  END IF;

  PERFORM public.payment_audit_insert(
    _actor_id, 'admin', 'payment.manual_confirm_presencial',
    'transaction', tx.id, tx.order_id, tx.id, NULL, 'paid',
    tx.amount_cents,
    jsonb_build_object(
      'method', _method,
      'fulfillment_type', ord.fulfillment_type,
      'order_payment_method', ord.payment_method,
      'received_amount_cents', _received_amount_cents,
      'change_for_cents', tx.change_for_cents,
      'note', nullif(trim(coalesce(_note, '')), '')));
  RETURN jsonb_build_object(
    'ok', true, 'duplicate', false, 'transaction_id', tx.id,
    'order_id', tx.order_id, 'transaction_status', tx.status,
    'amount_cents', tx.amount_cents, 'fee_cents', tx.fee_cents,
    'net_cents', tx.net_cents,
    'change_for_cents', tx.change_for_cents, 'paid_at', tx.paid_at);
END $$;
REVOKE ALL ON FUNCTION public.manual_confirm_presencial(
  uuid, uuid, text, text, integer, integer, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.manual_confirm_presencial(
  uuid, uuid, text, text, integer, integer, text)
  TO service_role;

-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- 10) request_refund (0015): reversão de fidelidade no estorno presencial.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.request_refund(
  _transaction_id uuid, _actor_id uuid, _amount_cents integer,
  _reason text, _idempotency_key text, _note text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  tx public.payment_transactions;
  refund_row public.payment_refunds;
  open_refunds integer;
  new_refunded integer;
  new_status text;
BEGIN
  IF _transaction_id IS NULL OR _actor_id IS NULL
     OR _amount_cents IS NULL OR _amount_cents <= 0
     OR _reason IS NULL OR _reason NOT IN (
          'customer_request', 'order_cancelled', 'duplicate_charge',
          'amount_error', 'product_issue', 'other')
     OR _idempotency_key IS NULL
     OR char_length(_idempotency_key) NOT BETWEEN 8 AND 200
     OR char_length(coalesce(_note, '')) > 500
     OR coalesce(_note, '') ~ '[0-9]{13,}' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_refund');
  END IF;
  IF NOT public.has_role(_actor_id, 'admin') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'forbidden');
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('request-refund:' || _transaction_id::text));
  SELECT * INTO refund_row FROM public.payment_refunds
  WHERE idempotency_key = _idempotency_key
  FOR UPDATE;
  IF FOUND THEN
    IF refund_row.transaction_id <> _transaction_id
       OR refund_row.amount_cents <> _amount_cents THEN
      RETURN jsonb_build_object(
        'ok', false, 'error', 'idempotency_conflict');
    END IF;
    SELECT * INTO tx FROM public.payment_transactions
    WHERE id = _transaction_id;
    RETURN jsonb_build_object(
      'ok', true, 'duplicate', true, 'refund_id', refund_row.id,
      'refund_status', refund_row.status,
      'transaction_id', tx.id, 'transaction_status', tx.status,
      'amount_cents', refund_row.amount_cents,
      'refunded_cents', tx.refunded_cents);
  END IF;

  SELECT * INTO tx FROM public.payment_transactions
  WHERE id = _transaction_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'ok', false, 'error', 'transaction_not_found');
  END IF;
  IF tx.status NOT IN ('paid', 'partially_refunded') THEN
    RETURN jsonb_build_object(
      'ok', false, 'error', 'transaction_not_refundable',
      'transaction_status', tx.status);
  END IF;
  SELECT coalesce(sum(amount_cents), 0)::integer INTO open_refunds
  FROM public.payment_refunds
  WHERE transaction_id = tx.id AND status IN ('requested', 'processing');
  IF tx.refunded_cents + open_refunds + _amount_cents > tx.amount_cents THEN
    RETURN jsonb_build_object(
      'ok', false, 'error', 'refund_exceeds_amount',
      'amount_cents', tx.amount_cents,
      'refunded_cents', tx.refunded_cents,
      'open_refunds_cents', open_refunds);
  END IF;

  IF tx.channel = 'presencial' THEN
    INSERT INTO public.payment_refunds (
      transaction_id, order_id, provider, idempotency_key,
      amount_cents, reason, note, status, sandbox, requested_by,
      processed_at)
    VALUES (
      tx.id, tx.order_id, NULL, _idempotency_key, _amount_cents,
      _reason, nullif(trim(coalesce(_note, '')), ''), 'succeeded',
      false, _actor_id, now())
    RETURNING * INTO refund_row;
    new_refunded := tx.refunded_cents + _amount_cents;
    new_status := CASE WHEN new_refunded = tx.amount_cents
                       THEN 'refunded' ELSE 'partially_refunded' END;
    UPDATE public.payment_transactions SET
      refunded_cents = new_refunded, status = new_status
    WHERE id = tx.id
    RETURNING * INTO tx;
    -- 0034: devolução presencial já feita reverte a fidelidade na
    -- fração acumulada (idempotente, 0023). Online reverte no
    -- webhook que confirmar (record_payment_event), não no pedido.
    IF tx.amount_cents > 0
       AND to_regprocedure(
         'public.loyalty_reverse_order_points(uuid,numeric,text)')
         IS NOT NULL THEN
      PERFORM public.loyalty_reverse_order_points(
        tx.order_id, new_refunded::numeric / tx.amount_cents,
        'payment_refund');
    END IF;
  ELSE
    INSERT INTO public.payment_refunds (
      transaction_id, order_id, provider, idempotency_key,
      amount_cents, reason, note, status, sandbox, requested_by)
    VALUES (
      tx.id, tx.order_id, tx.provider, _idempotency_key, _amount_cents,
      _reason, nullif(trim(coalesce(_note, '')), ''), 'requested',
      tx.sandbox, _actor_id)
    RETURNING * INTO refund_row;
  END IF;

  PERFORM public.payment_audit_insert(
    _actor_id, 'admin', 'payment.refund.requested', 'refund',
    refund_row.id, tx.order_id, tx.id, NULL, refund_row.status,
    _amount_cents,
    jsonb_build_object('reason', _reason, 'channel', tx.channel,
                       'transaction_status', tx.status,
                       'refunded_cents', tx.refunded_cents));
  RETURN jsonb_build_object(
    'ok', true, 'duplicate', false, 'refund_id', refund_row.id,
    'refund_status', refund_row.status, 'transaction_id', tx.id,
    'order_id', tx.order_id, 'transaction_status', tx.status,
    'amount_cents', refund_row.amount_cents,
    'refunded_cents', tx.refunded_cents, 'sandbox', tx.sandbox);
END $$;
REVOKE ALL ON FUNCTION public.request_refund(
  uuid, uuid, integer, text, text, text)
  FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 4) Outbox ack/fail com fencing de worker/lease. Assinatura nova
-- com defaults: a antiga sai p/ não ficar overload ambíguo; chamada
-- legada (sem worker) resolve na nova e mantém o comportamento.
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.ack_integration_outbox(uuid, text);
DROP FUNCTION IF EXISTS public.fail_integration_outbox(uuid, text, boolean);
CREATE OR REPLACE FUNCTION public.ack_integration_outbox(
  _outbox_id uuid, _external_id text DEFAULT NULL,
  _worker_id text DEFAULT NULL, _lease_attempt integer DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE row_out public.integration_outbox;
BEGIN
  PERFORM public.assert_integration_service();
  SELECT * INTO row_out FROM public.integration_outbox
  WHERE id = _outbox_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'outbox_not_found'; END IF;
  IF row_out.status = 'acked' THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true,
      'outbox_id', row_out.id, 'status', row_out.status);
  END IF;
  IF row_out.status = 'dead_letter' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'dead_letter',
      'outbox_id', row_out.id, 'status', row_out.status);
  END IF;
  -- 0034 fencing: com worker informado, só o dono do lease vigente
  -- (processing + locked_by + attempts do claim) confirma; worker
  -- stale (lease vencido e outro assumiu) é duplicate sem efeito.
  IF _worker_id IS NOT NULL AND (
       row_out.status <> 'processing'
       OR row_out.locked_by IS DISTINCT FROM left(_worker_id, 120)
       OR (_lease_attempt IS NOT NULL
           AND row_out.attempts <> _lease_attempt)) THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true,
      'stale', true, 'outbox_id', row_out.id,
      'status', row_out.status);
  END IF;
  UPDATE public.integration_outbox
  SET status = 'acked', sent_at = coalesce(sent_at, now()), acked_at = now(),
      locked_at = NULL, locked_by = NULL, last_error = NULL
  WHERE id = _outbox_id RETURNING * INTO row_out;
  UPDATE public.integration_connections
  SET last_sync_at = now(), last_error = NULL
  WHERE id = row_out.connection_id;
  IF coalesce(trim(_external_id), '') <> '' THEN
    INSERT INTO public.integration_entity_links
      (connection_id, entity_type, local_id, external_id, status,
       last_synced_hash, last_synced_at)
    VALUES (row_out.connection_id, row_out.entity_type, row_out.entity_id,
      trim(_external_id), 'ok', row_out.payload_hash, now())
    ON CONFLICT (connection_id, entity_type, local_id) DO UPDATE
      SET external_id = EXCLUDED.external_id, status = 'ok',
          last_synced_hash = EXCLUDED.last_synced_hash,
          last_synced_at = now();
  END IF;
  RETURN jsonb_build_object('ok', true, 'duplicate', false,
    'outbox_id', row_out.id, 'status', row_out.status);
END $$;
REVOKE ALL ON FUNCTION public.ack_integration_outbox(uuid, text, text, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ack_integration_outbox(uuid, text, text, integer)
  TO service_role;

CREATE OR REPLACE FUNCTION public.fail_integration_outbox(
  _outbox_id uuid, _error text, _retryable boolean DEFAULT true,
  _worker_id text DEFAULT NULL, _lease_attempt integer DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE row_out public.integration_outbox; dead boolean; next_at timestamptz;
BEGIN
  PERFORM public.assert_integration_service();
  SELECT * INTO row_out FROM public.integration_outbox
  WHERE id = _outbox_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'outbox_not_found'; END IF;
  IF row_out.status IN ('acked', 'dead_letter') THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true,
      'outbox_id', row_out.id, 'status', row_out.status);
  END IF;
  -- 0034 fencing (ver ack): fail de worker stale não derruba o
  -- lease de quem assumiu depois.
  IF _worker_id IS NOT NULL AND (
       row_out.status <> 'processing'
       OR row_out.locked_by IS DISTINCT FROM left(_worker_id, 120)
       OR (_lease_attempt IS NOT NULL
           AND row_out.attempts <> _lease_attempt)) THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true,
      'stale', true, 'outbox_id', row_out.id,
      'status', row_out.status);
  END IF;
  dead := NOT coalesce(_retryable, true)
          OR row_out.attempts >= row_out.max_attempts;
  next_at := now() + make_interval(
    secs => public.integration_backoff_seconds(row_out.attempts));
  UPDATE public.integration_outbox
  SET status = CASE WHEN dead THEN 'dead_letter' ELSE 'retry' END,
      next_attempt_at = CASE WHEN dead THEN next_attempt_at ELSE next_at END,
      locked_at = NULL, locked_by = NULL,
      last_error = left(coalesce(nullif(trim(_error), ''), 'dispatch_failed'), 1000)
  WHERE id = _outbox_id RETURNING * INTO row_out;
  UPDATE public.integration_connections
  SET last_error = row_out.last_error WHERE id = row_out.connection_id;
  PERFORM public.log_integration_event(row_out.connection_id,
    CASE WHEN dead THEN 'error' ELSE 'warn' END, row_out.event_type,
    row_out.entity_type, row_out.entity_id,
    CASE WHEN dead THEN 'Evento de integração foi para dead-letter.'
         ELSE 'Falha ao despachar evento de integração; nova tentativa agendada.' END,
    jsonb_build_object('outbox_id', row_out.id, 'attempts', row_out.attempts,
      'max_attempts', row_out.max_attempts, 'error', row_out.last_error));
  RETURN jsonb_build_object('ok', true, 'duplicate', false,
    'outbox_id', row_out.id, 'status', row_out.status,
    'attempts', row_out.attempts, 'next_attempt_at', row_out.next_attempt_at);
END $$;
REVOKE ALL ON FUNCTION public.fail_integration_outbox(uuid, text, boolean, text, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fail_integration_outbox(uuid, text, boolean, text, integer)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 6) order.status_changed: chave por ops_version.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.integration_enqueue_order_status()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE event_type text;
BEGIN
  IF OLD.status = NEW.status THEN RETURN NEW; END IF;
  event_type := CASE WHEN NEW.status = 'cancelled'
                     THEN 'order.cancelled' ELSE 'order.status_changed' END;
  PERFORM public.integration_enqueue_for_store(
    NEW.store_id, event_type, 'order', NEW.id::text,
    public.integration_order_payload(NEW.id, event_type, OLD.status),
    -- 0034: ops_version monotônico (epoch em segundos colidia em
    -- transições no mesmo segundo e engolia evento).
    'order:' || NEW.id::text || ':status:' || OLD.status || '->' || NEW.status
      || ':v' || NEW.ops_version::text, NULL);
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public.integration_enqueue_order_status()
  FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS orders_integration_status ON public.orders;
CREATE TRIGGER orders_integration_status
  AFTER UPDATE OF status ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.integration_enqueue_order_status();

-- Produtos: price/stock/catalog só com conexão existente e authority

COMMIT;
