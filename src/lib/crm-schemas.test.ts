import { describe, expect, it } from "vitest";
import {
  createSupportTicketSchema,
  enqueueCrmCampaignSchema,
  isMissingCrmMigrationError,
  listCrmCustomersSchema,
  previewCrmSegmentSchema,
  saveCrmCampaignSchema,
  saveCrmSegmentSchema,
  setMyCrmConsentSchema,
  updateCrmProviderSettingsSchema,
  updateSupportTicketAdminSchema,
} from "./crm-schemas";

const uuid = "00000000-0000-4000-8000-000000000001";

const channelOff = { enabled: false, provider: null, secretRef: null };
const providerBase = {
  email: channelOff,
  whatsapp: channelOff,
  push: channelOff,
  frequencyCapMax: 2,
  frequencyCapDays: 7,
};

describe("schemas CRM: strict e regras do core", () => {
  it("campo desconhecido não passa em nenhum input", () => {
    expect(() => listCrmCustomersSchema.parse({ search: "maria", admin: true })).toThrow();
    expect(() =>
      saveCrmSegmentSchema.parse({
        name: "Recorrentes",
        criteria: { kind: "recurrent", minOrders: 3, sql: "1=1" },
      }),
    ).toThrow();
    expect(enqueueCrmCampaignSchema.parse({ id: uuid }).id).toBe(uuid);
    expect(() => enqueueCrmCampaignSchema.parse({ id: "não-uuid" })).toThrow();
  });

  it("segmento por kind rejeita parâmetro irrelevante e categoria ausente", () => {
    expect(() =>
      saveCrmSegmentSchema.parse({
        name: "Fidelidade",
        criteria: { kind: "loyalty", days: 30 },
      }),
    ).toThrow(/não se aplica/);
    expect(() =>
      saveCrmSegmentSchema.parse({ name: "Categoria", criteria: { kind: "category" } }),
    ).toThrow(/categoria/);
    const ok = saveCrmSegmentSchema.parse({
      name: "Inativos",
      criteria: { kind: "inactive", days: 60, minOrders: 2 },
    });
    expect(ok.criteria).toMatchObject({ kind: "inactive", days: 60 });
    const slug = saveCrmSegmentSchema.parse({
      name: "Bebidas",
      criteria: { kind: "category", categorySlug: "BEBIDAS" },
    });
    expect(slug.criteria.categorySlug).toBe("bebidas");
  });

  it("preview exige critérios XOR segmento salvo", () => {
    expect(() => previewCrmSegmentSchema.parse({})).toThrow(/só um dos dois/);
    expect(() =>
      previewCrmSegmentSchema.parse({
        segmentId: uuid,
        criteria: { kind: "new", days: 7 },
      }),
    ).toThrow(/só um dos dois/);
    expect(previewCrmSegmentSchema.parse({ segmentId: uuid }).segmentId).toBe(uuid);
  });

  it("campanha: cupom, template e tetos são validados", () => {
    const base = {
      name: "Volta pra loja",
      type: "coupon" as const,
      channel: "in_app" as const,
      segmentId: uuid,
      body: "Cupom pra você voltar!",
      couponCode: "volta10",
    };
    expect(saveCrmCampaignSchema.parse(base).couponCode).toBe("VOLTA10");
    expect(() => saveCrmCampaignSchema.parse({ ...base, couponCode: null })).toThrow(/cupom/);
    expect(() => saveCrmCampaignSchema.parse({ ...base, body: "Olá, {{nome}}!" })).toThrow(
      /não é renderizada/,
    );
    expect(() => saveCrmCampaignSchema.parse({ ...base, channel: "email", subject: null })).toThrow(
      /assunto/,
    );
    expect(() => saveCrmCampaignSchema.parse({ ...base, channel: "sms" })).toThrow();
    expect(() => saveCrmCampaignSchema.parse({ ...base, purpose: "transactional" })).toThrow();
  });

  it("provedor por canal: ligar exige provider + secret_ref no padrão do banco", () => {
    expect(updateCrmProviderSettingsSchema.parse(providerBase).frequencyCapDays).toBe(7);
    expect(() =>
      updateCrmProviderSettingsSchema.parse({
        ...providerBase,
        email: { enabled: true, provider: null, secretRef: null },
      }),
    ).toThrow(/provedor/);
    expect(() =>
      updateCrmProviderSettingsSchema.parse({
        ...providerBase,
        whatsapp: { enabled: true, provider: "provedor-x", secretRef: null },
      }),
    ).toThrow(/secret_ref/);
    expect(() =>
      updateCrmProviderSettingsSchema.parse({
        ...providerBase,
        email: { enabled: true, provider: "Provedor X", secretRef: "CRM_EMAIL_API_KEY" },
      }),
    ).toThrow(/slug/);
    expect(() =>
      updateCrmProviderSettingsSchema.parse({
        ...providerBase,
        email: { enabled: true, provider: "provedor-x", secretRef: "chave-colada" },
      }),
    ).toThrow(/nome da referência/);
    const ok = updateCrmProviderSettingsSchema.parse({
      ...providerBase,
      email: { enabled: true, provider: "provedor-x", secretRef: "CRM_EMAIL_API_KEY" },
      frequencyCapDays: 0,
    });
    expect(ok.email.secretRef).toBe("CRM_EMAIL_API_KEY");
    expect(ok.frequencyCapDays).toBe(0);
  });

  it("suporte: cliente não se marca urgente; update vazio é rejeitado", () => {
    const ticket = {
      subject: "Pedido atrasado",
      category: "delivery" as const,
      body: "Não chegou ainda.",
    };
    expect(createSupportTicketSchema.parse(ticket).priority).toBe("normal");
    expect(() => createSupportTicketSchema.parse({ ...ticket, priority: "urgent" })).toThrow();
    expect(createSupportTicketSchema.parse({ ...ticket, category: "loyalty" }).category).toBe(
      "loyalty",
    );
    expect(() => updateSupportTicketAdminSchema.parse({ id: uuid })).toThrow(/o que muda/);
    expect(
      updateSupportTicketAdminSchema.parse({ id: uuid, assignedTo: null }).assignedTo,
    ).toBeNull();
  });

  it("consentimento próprio: canal válido (sem sms) e origem padrão", () => {
    const parsed = setMyCrmConsentSchema.parse({ channel: "whatsapp", granted: false });
    expect(parsed).toMatchObject({ channel: "whatsapp", granted: false, source: "preferencias" });
    expect(() => setMyCrmConsentSchema.parse({ channel: "sms", granted: true })).toThrow();
  });

  it("erro de migration ausente é reconhecido sem mascarar erro comum", () => {
    expect(isMissingCrmMigrationError({ code: "42P01", message: "relation does not exist" })).toBe(
      true,
    );
    expect(
      isMissingCrmMigrationError({ code: "PGRST202", message: "Could not find the function" }),
    ).toBe(true);
    expect(isMissingCrmMigrationError({ code: "23505", message: "duplicate key" })).toBe(false);
    expect(isMissingCrmMigrationError(null)).toBe(false);
  });
});
