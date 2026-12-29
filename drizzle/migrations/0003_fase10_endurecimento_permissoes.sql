-- Funções de gatilho não devem ser chamáveis pela API (os gatilhos continuam funcionando).
REVOKE EXECUTE ON FUNCTION public.block_loyalty_delete() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.guard_loyalty_tx() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.log_subscription_event() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.notification_whatsapp_consent() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.set_updated_at() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.sync_order_loyalty() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.validate_order_status() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.validate_subscription() FROM PUBLIC, anon, authenticated;

-- Avisos: o cliente só pode marcar como lido (título, texto e status de envio ficam com o servidor).
REVOKE UPDATE ON public.notifications FROM authenticated;
GRANT UPDATE (read_at) ON public.notifications TO authenticated;

-- Pedidos: o painel só muda o status; totais, itens e dados do cliente não podem ser editados pela API.
REVOKE UPDATE ON public.orders FROM authenticated;
GRANT UPDATE (status, updated_at) ON public.orders TO authenticated;

-- Recorrências: o cliente só altera quantidade, frequência, próxima data e situação.
REVOKE UPDATE ON public.subscriptions FROM authenticated;
GRANT UPDATE (quantity, frequency_days, next_date, status, updated_at) ON public.subscriptions TO authenticated;