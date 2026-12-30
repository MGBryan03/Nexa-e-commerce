import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Logo } from "@/components/Logo";
import { listAdminProducts } from "@/lib/admin.functions";
import {
  applySeasonalCampaign,
  DEFAULT_STOREFRONT_CONFIG,
  effectiveStorefrontVersion,
  normalizeStorefrontConfig,
  orderDepartments,
  SEASONAL_CAMPAIGNS,
  STOREFRONT_SECTION_LABELS,
  type SeasonalCampaign,
  type StorefrontConfig,
  type StorefrontSectionKey,
} from "@/lib/fase26-29-core";
import {
  listStorefrontVersions,
  restoreStorefrontVersion,
  saveStorefrontVersion,
} from "@/lib/fase26-29.functions";

/**
 * Fase 27 — editor visual da loja: seções arrastáveis, departamentos,
 * destaques, banners, cores/logo, menus, avisos, rodapé e campanhas
 * sazonais, com prévia celular/computador, rascunho, agendamento,
 * histórico de versões e restauração. Sem publicação, a vitrine segue
 * no padrão Mercado Matos (vermelho/logo oficiais). Sem a migration
 * 0038, o rascunho fica local e nada é publicado — dito na tela.
 */

const card = "rounded-xl border border-border bg-card p-4";
const btn =
  "rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50";
const btn2 =
  "inline-flex min-h-9 items-center gap-1 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50";
const input = "w-full rounded-md border border-input bg-background px-3 py-2 text-sm";
const LOCAL_KEY = "mm-storefront-editor-draft-v1";

const linksToText = (links: { label: string; href: string }[]) =>
  links.map((l) => `${l.label} | ${l.href}`).join("\n");
const textToLinks = (text: string) =>
  text
    .split("\n")
    .map((line) => {
      const [label, ...rest] = line.split("|");
      return { label: (label ?? "").trim(), href: rest.join("|").trim() };
    })
    .filter((l) => l.label && l.href);

export function StoreEditorPanel() {
  const qc = useQueryClient();
  const versionsFn = useServerFn(listStorefrontVersions);
  const versionsQuery = useQuery({
    queryKey: ["admin", "storefront-versions"],
    queryFn: () => versionsFn(),
    retry: false,
  });
  const catalogFn = useServerFn(listAdminProducts);
  const catalogQuery = useQuery({
    queryKey: ["admin", "products"],
    queryFn: () => catalogFn(),
    retry: false,
  });
  const saveFn = useServerFn(saveStorefrontVersion);
  const restoreFn = useServerFn(restoreStorefrontVersion);

  const [config, setConfig] = useState<StorefrontConfig>(DEFAULT_STOREFRONT_CONFIG);
  const [loaded, setLoaded] = useState(false);
  const [preview, setPreview] = useState<"mobile" | "desktop">("mobile");
  const [scheduleAt, setScheduleAt] = useState("");
  const [note, setNote] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [dragSection, setDragSection] = useState<StorefrontSectionKey | null>(null);
  const [featuredSearch, setFeaturedSearch] = useState("");

  const versions = useMemo(() => versionsQuery.data?.versions ?? [], [versionsQuery.data]);
  const available = versionsQuery.data?.available ?? false;
  const effective = useMemo(() => effectiveStorefrontVersion(versions, new Date()), [versions]);

  useEffect(() => {
    if (loaded || versionsQuery.isLoading) return;
    const latest = versions[0];
    if (latest) setConfig(latest.config);
    else {
      try {
        const local = localStorage.getItem(LOCAL_KEY);
        if (local) setConfig(normalizeStorefrontConfig(JSON.parse(local)));
      } catch {
        /* rascunho local ilegível: padrão Matos */
      }
    }
    setLoaded(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [versionsQuery.isLoading, versionsQuery.data]);

  useEffect(() => {
    if (!loaded) return;
    try {
      localStorage.setItem(LOCAL_KEY, JSON.stringify(config));
    } catch {
      /* sem storage local */
    }
  }, [config, loaded]);

  const refresh = () => void qc.invalidateQueries({ queryKey: ["admin", "storefront-versions"] });
  const saveMutation = useMutation({
    mutationFn: (status: "draft" | "scheduled" | "published") =>
      saveFn({
        data: {
          config: config as unknown as Record<string, unknown>,
          status,
          publishAt:
            status === "scheduled" && scheduleAt ? new Date(scheduleAt).toISOString() : null,
          note: note.trim() || undefined,
        },
      }),
    onSuccess: (res) => {
      setMessage(
        res.version.status === "published"
          ? `Versão ${res.version.version} publicada na vitrine.`
          : res.version.status === "scheduled"
            ? `Versão ${res.version.version} agendada para ${new Date(res.version.publishAt ?? "").toLocaleString("pt-BR")}.`
            : `Rascunho salvo como versão ${res.version.version} (não aparece para o cliente).`,
      );
      refresh();
    },
    onError: (e) =>
      setMessage(e instanceof Error ? e.message : "Não foi possível salvar a versão."),
  });
  const restoreMutation = useMutation({
    mutationFn: (versionId: string) => restoreFn({ data: { versionId } }),
    onSuccess: (res) => {
      setConfig(res.version.config);
      setMessage(`Versão anterior restaurada e publicada como versão ${res.version.version}.`);
      refresh();
    },
    onError: (e) =>
      setMessage(e instanceof Error ? e.message : "Não foi possível restaurar a versão."),
  });

  const categories = catalogQuery.data?.categories ?? [];
  const products = catalogQuery.data?.products ?? [];
  const orderedDepartments = orderDepartments(categories, config);
  const featuredProducts = config.featuredProductIds
    .map((id) => products.find((p) => p.id === id))
    .filter(Boolean);

  const moveSection = (key: StorefrontSectionKey, to: number) => {
    const sections = [...config.sections];
    const from = sections.findIndex((s) => s.key === key);
    if (from < 0) return;
    const [item] = sections.splice(from, 1);
    sections.splice(
      Math.max(0, Math.min(sections.length, to)),
      0,
      item as (typeof sections)[number],
    );
    setConfig({ ...config, sections });
  };
  const moveDepartment = (slug: string, delta: number) => {
    const order = orderedDepartments.map((d) => d.slug);
    const from = order.indexOf(slug);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= order.length) return;
    [order[from], order[to]] = [order[to] as string, order[from] as string];
    setConfig({ ...config, departmentOrder: order });
  };

  const field = (label: string, el: React.ReactNode) => (
    <label className="block text-sm">
      <span className="mb-1 block font-medium">{label}</span>
      {el}
    </label>
  );

  return (
    <section className="space-y-4" aria-label="Editor visual da loja">
      <div className={card}>
        <h2 className="font-semibold">Editor visual da loja</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Personalize seções, departamentos, destaques, banners, cores, logo, menus, avisos, rodapé
          e campanhas sazonais. Rascunho não aparece para o cliente; publicar cria uma versão nova e
          o histórico permite restaurar a anterior. Sem publicação, vale o padrão Mercado Matos
          (vermelho e logo oficiais).
        </p>
        {!available && !versionsQuery.isLoading && (
          <p
            role="alert"
            className="mt-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
          >
            Migration 0038 ainda não aplicada neste ambiente: o editor guarda o rascunho neste
            navegador e a prévia funciona, mas publicar/agendar/restaurar só após a migration ser
            aplicada pelo coordenador. Nada foi publicado.
          </p>
        )}
        <p className="mt-2 text-sm">
          Versão vigente na vitrine:{" "}
          <strong>{effective ? `v${effective.version}` : "padrão Mercado Matos"}</strong>
          {versions.length > 0 ? ` · ${versions.length} versão(ões) no histórico` : ""}
        </p>
        {message && (
          <p role="status" className="mt-2 text-sm font-medium">
            {message}
          </p>
        )}
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        <div className="space-y-4">
          <div className={card}>
            <h3 className="mb-2 font-semibold">Seções da página inicial (arraste para ordenar)</h3>
            <ul className="space-y-1">
              {config.sections.map((section, index) => (
                <li
                  key={section.key}
                  draggable
                  onDragStart={() => setDragSection(section.key)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={() => {
                    if (dragSection) moveSection(dragSection, index);
                    setDragSection(null);
                  }}
                  className="flex flex-wrap items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm"
                >
                  <span aria-hidden className="cursor-grab text-muted-foreground">
                    ⠿
                  </span>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={section.visible}
                      onChange={(e) =>
                        setConfig({
                          ...config,
                          sections: config.sections.map((s) =>
                            s.key === section.key ? { ...s, visible: e.target.checked } : s,
                          ),
                        })
                      }
                    />
                    {STOREFRONT_SECTION_LABELS[section.key]}
                  </label>
                  <input
                    className={`${input} min-w-32 flex-1`}
                    value={section.title}
                    placeholder="Título alternativo (opcional)"
                    aria-label={`Título de ${STOREFRONT_SECTION_LABELS[section.key]}`}
                    onChange={(e) =>
                      setConfig({
                        ...config,
                        sections: config.sections.map((s) =>
                          s.key === section.key ? { ...s, title: e.target.value } : s,
                        ),
                      })
                    }
                  />
                  <button
                    type="button"
                    className={btn2}
                    disabled={index === 0}
                    aria-label={`Subir ${STOREFRONT_SECTION_LABELS[section.key]}`}
                    onClick={() => moveSection(section.key, index - 1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className={btn2}
                    disabled={index === config.sections.length - 1}
                    aria-label={`Descer ${STOREFRONT_SECTION_LABELS[section.key]}`}
                    onClick={() => moveSection(section.key, index + 1)}
                  >
                    ↓
                  </button>
                </li>
              ))}
            </ul>
          </div>

          <div className={card}>
            <h3 className="mb-2 font-semibold">Departamentos</h3>
            {categories.length === 0 ? (
              <p className="text-sm text-muted-foreground">Departamentos indisponíveis agora.</p>
            ) : (
              <ul className="space-y-1 text-sm">
                {categories.map((cat) => {
                  const hidden = config.hiddenDepartments.includes(cat.slug);
                  return (
                    <li
                      key={cat.slug}
                      className="flex flex-wrap items-center gap-2 rounded-lg border border-border px-3 py-2"
                    >
                      <label className="flex min-w-0 flex-1 items-center gap-2">
                        <input
                          type="checkbox"
                          checked={!hidden}
                          onChange={(e) =>
                            setConfig({
                              ...config,
                              hiddenDepartments: e.target.checked
                                ? config.hiddenDepartments.filter((s) => s !== cat.slug)
                                : [...config.hiddenDepartments, cat.slug],
                            })
                          }
                        />
                        <span className={hidden ? "text-muted-foreground line-through" : ""}>
                          {cat.emoji} {cat.name}
                        </span>
                      </label>
                      <button
                        type="button"
                        className={btn2}
                        aria-label={`Subir ${cat.name}`}
                        onClick={() => moveDepartment(cat.slug, -1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className={btn2}
                        aria-label={`Descer ${cat.name}`}
                        onClick={() => moveDepartment(cat.slug, 1)}
                      >
                        ↓
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <div className={card}>
            <h3 className="mb-2 font-semibold">Produtos em destaque</h3>
            <input
              className={input}
              value={featuredSearch}
              onChange={(e) => setFeaturedSearch(e.target.value)}
              placeholder="Buscar produto para destacar..."
              aria-label="Buscar produto para destacar"
            />
            <p className="mt-1 text-xs text-muted-foreground">
              {config.featuredProductIds.length} selecionado(s); eles abrem a seção de destaques na
              ordem escolhida. Sem seleção, vale a popularidade real.
            </p>
            <ul className="mt-2 max-h-56 space-y-1 overflow-auto text-sm">
              {products
                .filter(
                  (p) =>
                    !featuredSearch.trim() ||
                    p.name.toLowerCase().includes(featuredSearch.trim().toLowerCase()),
                )
                .slice(0, 60)
                .map((p) => {
                  const selected = config.featuredProductIds.includes(p.id);
                  return (
                    <li key={p.id}>
                      <label className="flex items-center gap-2 rounded px-2 py-1 hover:bg-muted">
                        <input
                          type="checkbox"
                          checked={selected}
                          onChange={(e) =>
                            setConfig({
                              ...config,
                              featuredProductIds: e.target.checked
                                ? [...config.featuredProductIds, p.id].slice(0, 48)
                                : config.featuredProductIds.filter((id) => id !== p.id),
                            })
                          }
                        />
                        {p.name}
                      </label>
                    </li>
                  );
                })}
            </ul>
          </div>

          <div className={card}>
            <h3 className="mb-2 font-semibold">Banners</h3>
            <div className="space-y-3">
              {config.banners.map((banner, index) => (
                <fieldset key={banner.id} className="space-y-2 rounded-lg border border-border p-3">
                  <legend className="px-1 text-sm font-semibold">Banner {index + 1}</legend>
                  {field(
                    "Título",
                    <input
                      className={input}
                      value={banner.title}
                      onChange={(e) =>
                        setConfig({
                          ...config,
                          banners: config.banners.map((b) =>
                            b.id === banner.id ? { ...b, title: e.target.value } : b,
                          ),
                        })
                      }
                    />,
                  )}
                  {field(
                    "Subtítulo",
                    <input
                      className={input}
                      value={banner.subtitle}
                      onChange={(e) =>
                        setConfig({
                          ...config,
                          banners: config.banners.map((b) =>
                            b.id === banner.id ? { ...b, subtitle: e.target.value } : b,
                          ),
                        })
                      }
                    />,
                  )}
                  {field(
                    "Imagem (URL https, opcional)",
                    <input
                      className={input}
                      value={banner.imageUrl ?? ""}
                      placeholder="https://..."
                      onChange={(e) =>
                        setConfig({
                          ...config,
                          banners: config.banners.map((b) =>
                            b.id === banner.id
                              ? { ...b, imageUrl: e.target.value.trim() || null }
                              : b,
                          ),
                        })
                      }
                    />,
                  )}
                  {field(
                    "Link (interno /... ou https)",
                    <input
                      className={input}
                      value={banner.href}
                      placeholder="/ofertas"
                      onChange={(e) =>
                        setConfig({
                          ...config,
                          banners: config.banners.map((b) =>
                            b.id === banner.id ? { ...b, href: e.target.value } : b,
                          ),
                        })
                      }
                    />,
                  )}
                  <div className="flex flex-wrap gap-2">
                    <label className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={banner.active}
                        onChange={(e) =>
                          setConfig({
                            ...config,
                            banners: config.banners.map((b) =>
                              b.id === banner.id ? { ...b, active: e.target.checked } : b,
                            ),
                          })
                        }
                      />
                      Ativo
                    </label>
                    <button
                      type="button"
                      className={btn2}
                      onClick={() =>
                        setConfig({
                          ...config,
                          banners: config.banners.filter((b) => b.id !== banner.id),
                        })
                      }
                    >
                      Remover banner
                    </button>
                  </div>
                </fieldset>
              ))}
              <button
                type="button"
                className={btn2}
                disabled={config.banners.length >= 10}
                onClick={() =>
                  setConfig({
                    ...config,
                    banners: [
                      ...config.banners,
                      {
                        id: `banner-${Date.now()}`,
                        title: "",
                        subtitle: "",
                        imageUrl: null,
                        href: "/ofertas",
                        active: true,
                      },
                    ],
                  })
                }
              >
                Adicionar banner
              </button>
            </div>
          </div>

          <div className={card}>
            <h3 className="mb-3 font-semibold">Cores, logo, menus, avisos e rodapé</h3>
            <div className="grid gap-3 sm:grid-cols-3">
              {(
                [
                  ["primary", "Cor principal"],
                  ["primaryDark", "Cor principal escura"],
                  ["ink", "Cor de contraste"],
                ] as const
              ).map(([key, label]) => (
                <label key={key} className="text-sm">
                  <span className="mb-1 block font-medium">{label}</span>
                  <span className="flex items-center gap-2">
                    <input
                      type="color"
                      value={config.colors[key]}
                      aria-label={label}
                      onChange={(e) =>
                        setConfig({
                          ...config,
                          colors: { ...config.colors, [key]: e.target.value },
                        })
                      }
                    />
                    <code className="text-xs">{config.colors[key]}</code>
                  </span>
                </label>
              ))}
            </div>
            <div className="mt-3 grid gap-3">
              {field(
                "Logo (URL https; vazio = logo oficial Mercado Matos)",
                <input
                  className={input}
                  value={config.logoUrl ?? ""}
                  placeholder="https://..."
                  onChange={(e) => setConfig({ ...config, logoUrl: e.target.value.trim() || null })}
                />,
              )}
              {field(
                "Campanha sazonal",
                <select
                  className={input}
                  value={config.campaign}
                  onChange={(e) =>
                    setConfig(applySeasonalCampaign(config, e.target.value as SeasonalCampaign))
                  }
                >
                  {SEASONAL_CAMPAIGNS.map((c) => (
                    <option key={c.key || "none"} value={c.key}>
                      {c.label}
                    </option>
                  ))}
                </select>,
              )}
              {field(
                "Aviso no topo da loja",
                <input
                  className={input}
                  value={config.announcement}
                  maxLength={200}
                  onChange={(e) => setConfig({ ...config, announcement: e.target.value })}
                />,
              )}
              {field(
                "Menu (uma linha por item: Rótulo | /caminho)",
                <textarea
                  className={input}
                  rows={3}
                  value={linksToText(config.menuLinks)}
                  onChange={(e) => setConfig({ ...config, menuLinks: textToLinks(e.target.value) })}
                  placeholder={"Ofertas | /ofertas\nReceitas | /receitas"}
                />,
              )}
              {field(
                "Texto do rodapé",
                <textarea
                  className={input}
                  rows={2}
                  value={config.footerText}
                  maxLength={300}
                  onChange={(e) => setConfig({ ...config, footerText: e.target.value })}
                />,
              )}
              {field(
                "Links do rodapé (Rótulo | /caminho)",
                <textarea
                  className={input}
                  rows={3}
                  value={linksToText(config.footerLinks)}
                  onChange={(e) =>
                    setConfig({ ...config, footerLinks: textToLinks(e.target.value) })
                  }
                />,
              )}
              <button
                type="button"
                className={btn2}
                onClick={() => setConfig(DEFAULT_STOREFRONT_CONFIG)}
              >
                Voltar ao padrão Mercado Matos
              </button>
            </div>
          </div>
        </div>

        <div className="space-y-4">
          <div className={card}>
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <h3 className="font-semibold">Prévia</h3>
              <div className="ml-auto flex gap-2" role="group" aria-label="Tamanho da prévia">
                {(["mobile", "desktop"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    aria-pressed={preview === mode}
                    className={preview === mode ? btn : btn2}
                    onClick={() => setPreview(mode)}
                  >
                    {mode === "mobile" ? "Celular" : "Computador"}
                  </button>
                ))}
              </div>
            </div>
            <div
              className={`mx-auto overflow-hidden rounded-xl border border-border ${preview === "mobile" ? "max-w-sm" : "max-w-full"}`}
              aria-label={`Prévia ${preview === "mobile" ? "no celular" : "no computador"}`}
            >
              {config.announcement && (
                <p
                  className="px-3 py-2 text-center text-xs font-semibold text-white"
                  style={{ background: config.colors.primaryDark }}
                >
                  {config.announcement}
                </p>
              )}
              <div
                className="flex items-center gap-3 px-3 py-3 text-white"
                style={{ background: config.colors.ink }}
              >
                {config.logoUrl ? (
                  <img src={config.logoUrl} alt="Logo da prévia" className="h-8 object-contain" />
                ) : (
                  <Logo className="h-8" />
                )}
                <nav className="flex flex-wrap gap-2 text-xs" aria-label="Menu da prévia">
                  {(config.menuLinks.length
                    ? config.menuLinks
                    : [
                        { label: "Início", href: "/" },
                        { label: "Ofertas", href: "/ofertas" },
                      ]
                  ).map((l) => (
                    <span key={`${l.label}-${l.href}`}>{l.label}</span>
                  ))}
                </nav>
              </div>
              <div className="space-y-3 bg-background p-3">
                {config.banners
                  .filter((b) => b.active && b.title)
                  .map((banner) => (
                    <div
                      key={banner.id}
                      className="rounded-lg p-3 text-white"
                      style={{ background: config.colors.primary }}
                    >
                      <p className="font-bold">{banner.title}</p>
                      {banner.subtitle && <p className="text-sm opacity-90">{banner.subtitle}</p>}
                      {banner.imageUrl && (
                        <img
                          src={banner.imageUrl}
                          alt=""
                          className="mt-2 max-h-32 w-full rounded object-cover"
                        />
                      )}
                    </div>
                  ))}
                {config.sections
                  .filter((s) => s.visible)
                  .map((section) => (
                    <div key={section.key} className="rounded-lg border border-border p-3">
                      <p className="text-sm font-bold" style={{ color: config.colors.primary }}>
                        {section.title || STOREFRONT_SECTION_LABELS[section.key]}
                      </p>
                      {section.key === "departments" && (
                        <p className="mt-1 text-xs text-muted-foreground">
                          {orderedDepartments
                            .slice(0, 8)
                            .map((d) => d.name)
                            .join(" · ") || "Sem departamentos visíveis"}
                        </p>
                      )}
                      {section.key === "highlights" && featuredProducts.length > 0 && (
                        <p className="mt-1 text-xs text-muted-foreground">
                          {featuredProducts.map((p) => p?.name).join(" · ")}
                        </p>
                      )}
                    </div>
                  ))}
              </div>
              <div
                className="px-3 py-3 text-xs text-white"
                style={{ background: config.colors.ink }}
              >
                <p>
                  {config.footerText || "Mercado Matos — suas compras de forma rápida e prática."}
                </p>
                {config.footerLinks.length > 0 && (
                  <p className="mt-1 opacity-80">
                    {config.footerLinks.map((l) => l.label).join(" · ")}
                  </p>
                )}
              </div>
            </div>
          </div>

          <div className={card}>
            <h3 className="mb-3 font-semibold">Salvar, agendar ou publicar</h3>
            <div className="grid gap-3">
              {field(
                "Observação da versão (opcional)",
                <input
                  className={input}
                  value={note}
                  maxLength={300}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Ex.: campanha de Natal"
                />,
              )}
              {field(
                "Agendar publicação para",
                <input
                  className={input}
                  type="datetime-local"
                  value={scheduleAt}
                  onChange={(e) => setScheduleAt(e.target.value)}
                />,
              )}
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className={btn2}
                  disabled={saveMutation.isPending}
                  onClick={() => saveMutation.mutate("draft")}
                >
                  Salvar rascunho
                </button>
                <button
                  type="button"
                  className={btn2}
                  disabled={saveMutation.isPending || !scheduleAt}
                  onClick={() => saveMutation.mutate("scheduled")}
                >
                  Agendar publicação
                </button>
                <button
                  type="button"
                  className={btn}
                  disabled={saveMutation.isPending}
                  onClick={() => saveMutation.mutate("published")}
                >
                  Publicar agora
                </button>
              </div>
            </div>
          </div>

          <div className={card}>
            <h3 className="mb-2 font-semibold">Histórico de versões</h3>
            {versions.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Nenhuma versão salva ainda{available ? "" : " (migration 0038 pendente)"}. A vitrine
                usa o padrão Mercado Matos.
              </p>
            ) : (
              <ul className="divide-y divide-border text-sm">
                {versions.map((v) => (
                  <li key={v.id} className="flex flex-wrap items-center gap-2 py-2">
                    <span className="min-w-0 flex-1">
                      <strong>v{v.version}</strong> ·{" "}
                      {v.status === "published"
                        ? "publicada"
                        : v.status === "scheduled"
                          ? `agendada para ${v.publishAt ? new Date(v.publishAt).toLocaleString("pt-BR") : "—"}`
                          : v.status === "draft"
                            ? "rascunho"
                            : "arquivada"}
                      {effective?.id === v.id ? " · vigente" : ""}
                      {v.note ? ` · ${v.note}` : ""}
                      <span className="block text-xs text-muted-foreground">
                        {new Date(v.createdAt).toLocaleString("pt-BR")}
                      </span>
                    </span>
                    <button type="button" className={btn2} onClick={() => setConfig(v.config)}>
                      Abrir no editor
                    </button>
                    <button
                      type="button"
                      className={btn2}
                      disabled={restoreMutation.isPending}
                      onClick={() => restoreMutation.mutate(v.id)}
                    >
                      Restaurar e publicar
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
