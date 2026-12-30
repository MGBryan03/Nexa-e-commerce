import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Loading } from "@/components/Loading";
import { formatBRL } from "@/data/products";
import { ASSIGNMENT_STATUS_LABEL, mapsNavigationUrl, phoneHref } from "@/lib/logistics-core";
import {
  courierConfirmDelivery,
  courierReportFailed,
  courierReportOccurrence,
  courierStartDelivery,
  getMyDeliveries,
  type CourierDelivery,
} from "@/lib/logistics.functions";

/**
 * Área do entregador (Fase 27): só as entregas atribuídas a ele, com o
 * mínimo necessário (endereço, contato autorizado, itens, valor).
 * Sem acesso ao painel administrativo, sem notas internas/custo.
 * Navegação é link para app de mapas pelo endereço — sem distância,
 * tempo estimado ou rastreamento GPS.
 */

const input = "w-full rounded-md border border-input bg-background px-3 py-2 text-sm";
const btn =
  "rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50";
const btn2 =
  "inline-flex items-center gap-1 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50";

type ServerCall = (args: { data: Record<string, unknown> }) => Promise<unknown>;
const errText = (e: unknown): string =>
  e instanceof Error ? e.message : typeof e === "string" ? e : "Erro inesperado.";

export function CourierPanel() {
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const getDeliveries = useServerFn(getMyDeliveries) as unknown as ServerCall;
  const deliveries = useQuery({
    queryKey: ["courier", "deliveries"],
    queryFn: () => getDeliveries({ data: {} }) as Promise<{ deliveries: CourierDelivery[] }>,
    refetchInterval: 15_000,
  });

  const run = async (action: () => Promise<unknown>, okText: string) => {
    setNotice(null);
    try {
      await action();
      setNotice({ ok: true, text: okText });
      void queryClient.invalidateQueries({ queryKey: ["courier"] });
    } catch (e) {
      setNotice({ ok: false, text: errText(e) });
    }
  };

  if (deliveries.isLoading)
    return <Loading label="Carregando suas entregas..." className="justify-center py-16" />;
  if (deliveries.error && !deliveries.data)
    return (
      <div
        role="alert"
        className="rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm"
      >
        <p className="font-semibold">Não foi possível carregar suas entregas.</p>
        <p className="mt-1">{errText(deliveries.error)}</p>
        <button type="button" className={`${btn2} mt-3`} onClick={() => void deliveries.refetch()}>
          Tentar de novo
        </button>
      </div>
    );

  const list = deliveries.data?.deliveries ?? [];
  return (
    <div className="space-y-4">
      {deliveries.error && (
        <div
          role="alert"
          className="rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-sm"
        >
          Não foi possível atualizar agora; mostrando a última lista carregada.{" "}
          <button
            type="button"
            className="font-semibold underline"
            onClick={() => void deliveries.refetch()}
          >
            Tentar de novo
          </button>
        </div>
      )}
      {notice && (
        <p
          className={`rounded-xl border p-3 text-sm ${
            notice.ok
              ? "border-emerald-500/40 bg-emerald-500/10"
              : "border-destructive/40 bg-destructive/10"
          }`}
          role="status"
        >
          {notice.text}
        </p>
      )}
      {!list.length && (
        <p className="rounded-xl border border-border bg-card p-6 text-center text-muted-foreground">
          Nenhuma entrega atribuída a você agora.
        </p>
      )}
      {list.map((d) => (
        <DeliveryCard key={d.assignmentId} delivery={d} run={run} />
      ))}
    </div>
  );
}

function DeliveryCard({
  delivery: d,
  run,
}: {
  delivery: CourierDelivery;
  run: (action: () => Promise<unknown>, okText: string) => Promise<void>;
}) {
  const start = useServerFn(courierStartDelivery) as unknown as ServerCall;
  const occurrence = useServerFn(courierReportOccurrence) as unknown as ServerCall;
  const failed = useServerFn(courierReportFailed) as unknown as ServerCall;
  const confirm = useServerFn(courierConfirmDelivery) as unknown as ServerCall;
  const [code, setCode] = useState("");
  const [receiver, setReceiver] = useState("");
  const maps = d.deliveryAddress ? mapsNavigationUrl(d.deliveryAddress, d.deliveryCep) : null;
  const tel = phoneHref(d.customerPhone);
  const out = d.assignmentStatus === "out_for_delivery";

  return (
    <article className="rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <strong className="text-lg">{d.orderNumber}</strong>
        <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-semibold">
          {ASSIGNMENT_STATUS_LABEL[d.assignmentStatus] ?? d.assignmentStatus}
        </span>
        {d.routeSequence != null && (
          <span className="text-sm text-muted-foreground">Posição {d.routeSequence} na rota</span>
        )}
        <span className="text-sm text-muted-foreground">
          {d.deliveryDate} · {d.deliverySlot}
        </span>
      </div>
      <p className="mt-2 font-medium">{d.customerName}</p>
      <p className="text-sm text-muted-foreground">
        {d.deliveryAddress ?? "Endereço não informado"}
        {d.deliveryCep ? ` · CEP ${d.deliveryCep}` : ""}
      </p>
      {d.deliveryInstructions && (
        <p className="mt-1 text-sm">Orientações: {d.deliveryInstructions}</p>
      )}
      <p className="mt-1 text-sm">
        Total {formatBRL(d.total)}
        {d.paymentMethod ? ` · ${d.paymentMethod}` : ""}
      </p>
      {!!d.items.length && (
        <ul className="mt-2 list-inside list-disc text-sm text-muted-foreground">
          {d.items.map((i, idx) => (
            <li key={idx}>
              {i.quantity} × {i.productName} ({i.productUnit})
            </li>
          ))}
        </ul>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        {maps && (
          <a className={btn2} href={maps} target="_blank" rel="noreferrer">
            Abrir navegação
          </a>
        )}
        {tel && (
          <a className={btn2} href={tel}>
            Ligar para o cliente
          </a>
        )}
        {!out && (
          <button
            className={btn}
            onClick={() =>
              void run(
                () =>
                  start({
                    data: {
                      assignmentId: d.assignmentId,
                      occurrence: null,
                      idempotencyKey: `start-${d.assignmentId}`,
                    },
                  }),
                "Entrega iniciada. Boa rota!",
              )
            }
          >
            Iniciar entrega
          </button>
        )}
        <button
          className={btn2}
          onClick={() => {
            const text = window.prompt("Descreva a ocorrência:");
            if (!text) return;
            void run(
              () =>
                occurrence({
                  data: {
                    assignmentId: d.assignmentId,
                    occurrence: text,
                    idempotencyKey: `occ-${d.assignmentId}-${Date.now()}`,
                  },
                }),
              "Ocorrência registrada.",
            );
          }}
        >
          Registrar ocorrência
        </button>
        {out && (
          <button
            className={btn2}
            onClick={() => {
              const text = window.prompt("Motivo da tentativa frustrada:");
              if (!text) return;
              void run(
                () =>
                  failed({
                    data: {
                      assignmentId: d.assignmentId,
                      occurrence: text,
                      idempotencyKey: `fail-${d.assignmentId}`,
                    },
                  }),
                "Tentativa frustrada registrada. A loja vai reatribuir.",
              );
            }}
          >
            Tentativa frustrada
          </button>
        )}
      </div>
      {out && (
        <div className="mt-4 grid gap-2 border-t border-border pt-3 sm:grid-cols-3">
          <input
            className={input}
            inputMode="numeric"
            placeholder="Código de recebimento do cliente"
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 8))}
            aria-label="Código de recebimento"
          />
          <input
            className={input}
            placeholder="Quem recebeu (opcional)"
            value={receiver}
            onChange={(e) => setReceiver(e.target.value)}
          />
          <button
            className={btn}
            disabled={code.length < 4}
            onClick={() =>
              void run(
                () =>
                  confirm({
                    data: {
                      assignmentId: d.assignmentId,
                      proofCode: code,
                      receiverName: receiver || null,
                      occurrence: null,
                      idempotencyKey: `confirm-${d.assignmentId}`,
                    },
                  }),
                "Entrega confirmada. Obrigado!",
              )
            }
          >
            Confirmar entrega
          </button>
        </div>
      )}
    </article>
  );
}
