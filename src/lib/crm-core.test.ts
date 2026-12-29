import { describe, expect, it } from "vitest";
import {
  CAMPAIGN_STATUS_LABELS,
  DELIVERY_STATUS_LABELS,
  TICKET_STATUS_LABELS,
  allowedTicketTransitions,
  canTransitionCampaign,
  canTransitionTicket,
  decideConsent,
  describeSegmentCriteria,
  evaluateFrequencyCap,
  extractTemplateVariables,
  isCampaignEditable,
  isExternalChannel,
  nextRetryAt,
  normalizeSegmentCriteria,
  renderTemplate,
  retryDelaySeconds,
  segmentCriteriaFromDb,
  segmentCriteriaToDb,
  shouldRetryDelivery,
  summarizeDeliveries,
  validateCampaignDraft,
  validateSegmentCriteria,
  validateTemplate,
} from "./crm-core";

describe("segmentos: kind, validação e descrição transparente", () => {
  it("descrição explicita parâmetros e padrões do banco", () => {
    expect(describeSegmentCriteria({ kind: "new" })).toContain("últimos 30 dia(s)");
    expect(describeSegmentCriteria({ kind: "new", days: 7, minOrders: 1 })).toContain(
      "pelo menos 1 pedido(s)",
    );
    expect(describeSegmentCriteria({ kind: "recurrent" })).toContain("pelo menos 2 pedido(s)");
    const inactive = describeSegmentCriteria({ kind: "inactive" });
    expect(inactive).toContain("mais de 60 dia(s)");
    expect(inactive).toContain("Quem nunca comprou não entra");
    expect(describeSegmentCriteria({ kind: "abandoned_cart", days: 3 })).toContain(
      "carrinho abandonado",
    );
    expect(describeSegmentCriteria({ kind: "loyalty", minPoints: 500 })).toContain("500 ponto(s)");
    expect(
      describeSegmentCriteria({ kind: "category", categorySlug: "bebidas", days: 90 }),
    ).toContain("categoria “bebidas”");
    expect(describeSegmentCriteria({ kind: "birthday", month: 12 })).toContain("dezembro");
    expect(describeSegmentCriteria({ kind: "birthday" })).toContain("neste mês");
  });

  it("parâmetro irrelevante p/ o kind e conflitos são rejeitados", () => {
    expect(validateSegmentCriteria({ kind: "loyalty", days: 30 }).join(" ")).toMatch(
      /não se aplica/,
    );
    expect(validateSegmentCriteria({ kind: "category" }).join(" ")).toMatch(/categoria/);
    expect(
      validateSegmentCriteria({ kind: "category", categorySlug: "Bebidas!" }).join(" "),
    ).toMatch(/inválida/);
    expect(validateSegmentCriteria({ kind: "birthday", month: 5, days: 10 }).join(" ")).toMatch(
      /não os dois/,
    );
    expect(validateSegmentCriteria({ kind: "birthday", month: 13 }).join(" ")).toMatch(/inteiro/);
    expect(validateSegmentCriteria({ kind: "inactive", days: 45, minOrders: 2 })).toEqual([]);
  });

  it("normalize e conversão p/ jsonb do banco são fiéis", () => {
    expect(
      normalizeSegmentCriteria({ kind: "category", categorySlug: " Bebidas ", days: null }),
    ).toEqual({ kind: "category", categorySlug: "bebidas" });
    expect(
      segmentCriteriaToDb({ kind: "inactive", days: 45, minOrders: 2, minPoints: 10 }),
    ).toEqual({ kind: "inactive", days: 45, min_orders: 2 });
    expect(segmentCriteriaFromDb({ kind: "loyalty", min_points: 300, chave_estranha: 1 })).toEqual({
      kind: "loyalty",
      minPoints: 300,
    });
    expect(segmentCriteriaFromDb(null)).toEqual({ kind: "new" });
  });
});

describe("consentimento: marketing × transacional", () => {
  it("marketing só com opt-in explícito; recusado e desconhecido bloqueiam", () => {
    const base = {
      purpose: "marketing" as const,
      channel: "in_app" as const,
      hasDestination: true,
    };
    expect(decideConsent({ ...base, consent: "granted" }).allowed).toBe(true);
    expect(decideConsent({ ...base, consent: "denied" })).toMatchObject({
      allowed: false,
      reason: "consent_denied",
    });
    expect(decideConsent({ ...base, consent: "unknown" })).toMatchObject({
      allowed: false,
      reason: "no_marketing_consent",
    });
    expect(decideConsent({ ...base, consent: null }).allowed).toBe(false);
  });

  it("transacional não depende de opt-in de marketing", () => {
    const decision = decideConsent({
      purpose: "transactional",
      channel: "in_app",
      consent: "denied",
      hasDestination: true,
    });
    expect(decision.allowed).toBe(true);
    expect(decision.message).toMatch(/transacional/i);
  });

  it("sem destino e canal externo sem provedor bloqueiam", () => {
    expect(
      decideConsent({
        purpose: "transactional",
        channel: "email",
        hasDestination: false,
        providerReady: true,
      }),
    ).toMatchObject({ allowed: false, reason: "missing_destination" });
    expect(isExternalChannel("whatsapp")).toBe(true);
    expect(isExternalChannel("in_app")).toBe(false);
    expect(
      decideConsent({
        purpose: "marketing",
        channel: "whatsapp",
        consent: "granted",
        hasDestination: true,
        providerReady: false,
      }),
    ).toMatchObject({ allowed: false, reason: "provider_not_configured" });
  });
});

describe("campanhas: estados e rascunho", () => {
  it("transições seguem a máquina de estados do banco", () => {
    expect(canTransitionCampaign("draft", "queued")).toBe(true);
    expect(canTransitionCampaign("draft", "completed")).toBe(false);
    expect(canTransitionCampaign("scheduled", "draft")).toBe(true);
    expect(canTransitionCampaign("queued", "processing")).toBe(true);
    expect(canTransitionCampaign("queued", "cancelled")).toBe(true);
    expect(canTransitionCampaign("processing", "completed")).toBe(true);
    expect(canTransitionCampaign("completed", "cancelled")).toBe(false);
    expect(canTransitionCampaign("cancelled", "draft")).toBe(false);
    expect(isCampaignEditable("scheduled")).toBe(true);
    expect(isCampaignEditable("queued")).toBe(false);
    expect(CAMPAIGN_STATUS_LABELS.queued).toBe("Na fila");
  });

  it("cupom exige código válido; e-mail exige assunto; tetos do banco", () => {
    const errors = validateCampaignDraft({
      type: "coupon",
      channel: "email",
      subject: null,
      body: "x".repeat(501),
      couponCode: null,
    });
    expect(errors.join(" ")).toMatch(/assunto/);
    expect(errors.join(" ")).toMatch(/limite de 500/);
    expect(errors.join(" ")).toMatch(/código do cupom/);
    expect(
      validateCampaignDraft({
        type: "coupon",
        channel: "in_app",
        body: "Use o cupom da campanha.",
        couponCode: "VOLTA10",
      }),
    ).toEqual([]);
    expect(
      validateCampaignDraft({
        type: "offer",
        channel: "in_app",
        body: "Oferta da semana.",
        couponCode: "código inválido!",
      }).join(" "),
    ).toMatch(/inválido/);
  });

  it("variável {{nome}} é recusada enquanto o envio não renderiza", () => {
    expect(
      validateCampaignDraft({
        type: "offer",
        channel: "in_app",
        body: "Olá, {{nome}}, oferta pra você!",
      }).join(" "),
    ).toMatch(/não é renderizada/);
  });

  it("agendamento no passado é rejeitado", () => {
    const now = new Date("2026-12-29T12:00:00Z");
    expect(
      validateCampaignDraft(
        {
          type: "reminder",
          channel: "push",
          body: "Lembrete da loja.",
          scheduledAt: "2026-12-29T11:00:00Z",
        },
        now,
      ).join(" "),
    ).toMatch(/futuro/);
  });
});

describe("template {{nome}} seguro", () => {
  it("substitui só a allowlist e deriva primeiro nome", () => {
    expect(
      renderTemplate("Olá, {{primeiro_nome}}! A {{loja}} agradece, {{ nome }}.", {
        nome: "Maria Silva",
        loja: "Mercado Matos",
      }),
    ).toBe("Olá, Maria! A Mercado Matos agradece, Maria Silva.");
    expect(extractTemplateVariables("{{nome}} {{email}} {{nome}}")).toEqual(["nome", "email"]);
  });

  it("variável com PII extra é erro, nunca renderiza", () => {
    for (const bad of ["{{email}}", "{{telefone}}", "{{cpf}}", "{{endereco}}"]) {
      expect(validateTemplate(`Oi ${bad}`).join(" ")).toMatch(/não permitida/);
      expect(() => renderTemplate(`Oi ${bad}`, { nome: "Maria" })).toThrow(/Template inválido/);
    }
    expect(validateTemplate("Oi {{nome}").join(" ")).toMatch(/malformadas/);
  });

  it("escapa HTML do valor e usa fallback sem inventar dado pessoal", () => {
    expect(renderTemplate("Olá, {{nome}}", { nome: "<script>alert(1)</script>" })).toBe(
      "Olá, &lt;script&gt;alert(1)&lt;/script&gt;",
    );
    expect(renderTemplate("Olá, {{nome}}!", { nome: null })).toBe("Olá, cliente!");
  });
});

describe("frequency cap e retry (espelho do banco)", () => {
  const now = new Date("2026-12-29T12:00:00Z");

  it("transacional é isento e janela 0 desliga o teto", () => {
    expect(
      evaluateFrequencyCap({
        purpose: "transactional",
        sentAt: ["2026-12-29T11:00:00Z", "2026-12-29T11:30:00Z"],
        now,
      }).allowed,
    ).toBe(true);
    expect(
      evaluateFrequencyCap({
        purpose: "marketing",
        sentAt: ["2026-12-29T11:00:00Z", "2026-12-29T11:30:00Z"],
        cap: { maxMessages: 2, windowDays: 0 },
        now,
      }).allowed,
    ).toBe(true);
  });

  it("teto por janela de dias bloqueia e informa quando libera", () => {
    const decision = evaluateFrequencyCap({
      purpose: "marketing",
      sentAt: ["2026-12-28T12:00:00Z", "2026-12-27T12:00:00Z"],
      cap: { maxMessages: 2, windowDays: 7 },
      now,
    });
    expect(decision.allowed).toBe(false);
    expect(decision.sentInWindow).toBe(2);
    expect(decision.remaining).toBe(0);
    expect(decision.nextAllowedAt).toBe("2027-01-03T12:00:00.000Z");

    const old = evaluateFrequencyCap({
      purpose: "marketing",
      sentAt: ["2026-12-01T12:00:00Z", "lixo"],
      now,
    });
    expect(old).toMatchObject({ allowed: true, sentInWindow: 0, nextAllowedAt: null });
  });

  it("backoff 5min×3^n teto 12h; retry só em failed dentro do teto", () => {
    expect(retryDelaySeconds(1)).toBe(300);
    expect(retryDelaySeconds(2)).toBe(900);
    expect(retryDelaySeconds(3)).toBe(2700);
    expect(retryDelaySeconds(20)).toBe(12 * 3600);
    expect(nextRetryAt(now, 2)).toBe("2026-12-29T12:15:00.000Z");
    expect(shouldRetryDelivery("failed", 1)).toBe(true);
    expect(shouldRetryDelivery("failed", 3)).toBe(false);
    expect(shouldRetryDelivery("bounced", 1)).toBe(false);
    expect(shouldRetryDelivery("blocked_consent", 1)).toBe(false);
    expect(DELIVERY_STATUS_LABELS.blocked_consent).toMatch(/sem consentimento/);
    expect(DELIVERY_STATUS_LABELS.disabled).toMatch(/Aguardando provedor/);
  });
});

describe("resumo de entregas honesto", () => {
  it("taxas só com denominador; sem tentativa é null", () => {
    const empty = summarizeDeliveries([]);
    expect(empty.total).toBe(0);
    expect(empty.deliveryRate).toBeNull();
    expect(empty.failureRate).toBeNull();

    const summary = summarizeDeliveries([
      "delivered",
      "sent",
      "failed",
      "blocked_consent",
      "suppressed_frequency",
      "disabled",
      "status-inventado",
    ]);
    expect(summary.total).toBe(6);
    expect(summary.byStatus.blocked_consent).toBe(1);
    expect(summary.deliveryRate).toBeCloseTo(2 / 3);
    expect(summary.failureRate).toBeCloseTo(1 / 3);
  });
});

describe("suporte: transições por ator", () => {
  it("equipe segue o mapa; cliente só reabre resolvido e confirma fechamento", () => {
    expect(canTransitionTicket("open", "in_progress", "staff")).toBe(true);
    expect(canTransitionTicket("waiting_customer", "resolved", "staff")).toBe(true);
    expect(canTransitionTicket("closed", "in_progress", "staff")).toBe(false);
    expect(canTransitionTicket("closed", "open", "staff")).toBe(true);

    expect(canTransitionTicket("resolved", "open", "customer")).toBe(true);
    expect(canTransitionTicket("closed", "open", "customer")).toBe(false);
    expect(canTransitionTicket("resolved", "closed", "customer")).toBe(true);
    expect(canTransitionTicket("open", "resolved", "customer")).toBe(false);
    expect(allowedTicketTransitions("resolved", "customer")).toEqual(["open", "closed"]);
    expect(TICKET_STATUS_LABELS.waiting_customer).toBe("Aguardando cliente");
  });
});
