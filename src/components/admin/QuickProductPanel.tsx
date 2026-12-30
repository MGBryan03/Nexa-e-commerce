import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { supabase } from "@/integrations/supabase/client";
import { saveProduct, type ProductInput } from "@/lib/admin.functions";
import {
  EMPTY_QUICK_DRAFT,
  incompleteProductIssues,
  isValidGtin,
  lastPriceChangePercent,
  parsePriceToCents,
  validateQuickProduct,
  type QuickProductDraft,
} from "@/lib/fase26-29-core";
import { listProductPriceHistory } from "@/lib/fase26-29.functions";

/**
 * Fase 28 — cadastro rápido do lojista: essencial na primeira tela
 * (nome, código de barras, preço, departamento, unidade, estoque
 * inicial e foto), avançado no formulário completo existente. Leitor
 * USB digita no campo + Enter; câmera usa BarcodeDetector quando o
 * navegador oferece (sem ele, aviso honesto). Rascunho salvo neste
 * navegador, duplicação, cadastro sequencial, tabela de preços,
 * histórico (0038), duplicidades e incompletos.
 */

const card = "rounded-xl border border-border bg-card p-4";
const btn =
  "rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50";
const btn2 =
  "inline-flex min-h-9 items-center gap-1 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50";
const input = "w-full rounded-md border border-input bg-background px-3 py-2 text-sm";
const DRAFT_KEY = "mm-quick-product-draft-v1";

export interface QuickProductRow {
  id: string;
  name: string;
  brand?: string | null;
  category_slug?: string | null;
  price?: number | string | null;
  old_price?: number | string | null;
  unit?: string | null;
  emoji?: string | null;
  image_url?: string | null;
  stock?: number | null;
  active?: boolean | null;
  featured?: boolean | null;
  sku?: string | null;
  ean?: string | null;
  [key: string]: unknown;
}

interface BarcodeDetectorLike {
  detect(source: CanvasImageSource): Promise<{ rawValue?: string }[]>;
}

const slugId = (name: string, barcode: string) => {
  const base = name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);
  const suffix = barcode.replace(/\D/g, "").slice(-6) || String(Date.now()).slice(-6);
  return `${base || "produto"}-${suffix}`.slice(0, 80);
};

export function QuickProductPanel({
  products,
  categories,
  onSaved,
  onOpenAdvanced,
}: {
  products: QuickProductRow[];
  categories: { slug: string; name: string }[];
  onSaved: () => void;
  onOpenAdvanced: (row: QuickProductRow) => void;
}) {
  const [draft, setDraft] = useState<QuickProductDraft>(() => {
    try {
      const local = localStorage.getItem(DRAFT_KEY);
      if (local) return { ...EMPTY_QUICK_DRAFT, ...JSON.parse(local) };
    } catch {
      /* rascunho ilegível */
    }
    return EMPTY_QUICK_DRAFT;
  });
  const [sequential, setSequential] = useState(true);
  const [savedCount, setSavedCount] = useState(0);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [cameraOn, setCameraOn] = useState(false);
  const [duplicateFrom, setDuplicateFrom] = useState("");
  const [priceSearch, setPriceSearch] = useState("");
  const [priceEdits, setPriceEdits] = useState<Record<string, string>>({});
  const [historyProductId, setHistoryProductId] = useState("");
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const saveFn = useServerFn(saveProduct);
  const historyFn = useServerFn(listProductPriceHistory);
  const historyQuery = useQuery({
    queryKey: ["admin", "price-history", historyProductId],
    queryFn: () => historyFn({ data: { productId: historyProductId } }),
    enabled: !!historyProductId,
    retry: false,
  });

  useEffect(() => {
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
    } catch {
      /* sem storage local */
    }
  }, [draft]);

  useEffect(
    () => () => {
      streamRef.current?.getTracks().forEach((t) => t.stop());
    },
    [],
  );

  const existing = useMemo(
    () =>
      products.map((p) => ({
        id: p.id,
        name: p.name,
        sku: p.sku ?? null,
        ean: p.ean ?? null,
        price: p.price == null ? null : Number(p.price),
        imageUrl: p.image_url ?? null,
        brand: p.brand ?? null,
        categorySlug: p.category_slug ?? null,
        unit: p.unit ?? null,
        stock: p.stock ?? null,
      })),
    [products],
  );
  const validation = validateQuickProduct(draft, existing);
  const incomplete = existing
    .map((p) => ({ product: p, issues: incompleteProductIssues(p) }))
    .filter((r) => r.issues.length > 0)
    .slice(0, 25);

  const set = <K extends keyof QuickProductDraft>(key: K, value: QuickProductDraft[K]) =>
    setDraft((d) => ({ ...d, [key]: value }));

  const stopCamera = () => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setCameraOn(false);
  };

  const startCamera = async () => {
    const Ctor = (
      window as unknown as {
        BarcodeDetector?: new (options?: { formats?: string[] }) => BarcodeDetectorLike;
      }
    ).BarcodeDetector;
    if (!Ctor || !navigator.mediaDevices?.getUserMedia) {
      setMessage(
        "Este navegador não oferece leitura de código de barras pela câmera. Use o leitor USB (ele digita no campo e confirma com Enter) ou digite o código.",
      );
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment" },
      });
      streamRef.current = stream;
      setCameraOn(true);
      requestAnimationFrame(async () => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play().catch(() => undefined);
        }
        const detector = new Ctor({
          formats: ["ean_13", "ean_8", "upc_a", "upc_e", "code_128"],
        });
        const tick = async () => {
          if (!streamRef.current || !videoRef.current) return;
          try {
            const codes = await detector.detect(videoRef.current);
            const raw = codes[0]?.rawValue?.replace(/\D/g, "");
            if (raw) {
              set("barcode", raw);
              setMessage(
                isValidGtin(raw)
                  ? `Código lido pela câmera: ${raw}.`
                  : `Código lido: ${raw} — confira o dígito verificador.`,
              );
              stopCamera();
              return;
            }
          } catch {
            /* quadro sem código: tenta de novo */
          }
          window.setTimeout(() => void tick(), 350);
        };
        void tick();
      });
    } catch {
      setMessage("Não foi possível abrir a câmera (permissão negada ou indisponível).");
      stopCamera();
    }
  };

  const uploadPhoto = async (file: File) => {
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
      setMessage("Use foto JPG, PNG ou WebP.");
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setMessage("A foto precisa ter no máximo 5 MB.");
      return;
    }
    setBusy(true);
    try {
      const ext = (file.name.split(".").pop() || "jpg").toLowerCase().replace(/[^a-z0-9]/g, "");
      const path = `rapido-${Date.now()}.${ext}`;
      const { error } = await supabase.storage
        .from("product-images")
        .upload(path, file, { contentType: file.type, upsert: true });
      if (error) throw error;
      const { data, error: e2 } = await supabase.storage
        .from("product-images")
        .createSignedUrl(path, 60 * 60 * 24 * 365 * 10);
      if (e2 || !data) throw e2;
      set("photoUrl", data.signedUrl);
      setMessage("Foto enviada e anexada ao rascunho.");
    } catch {
      setMessage("Não foi possível enviar a foto. Tente novamente.");
    } finally {
      setBusy(false);
    }
  };

  const saveQuick = async () => {
    if (validation.errors.length) {
      setMessage(validation.errors.join(" "));
      return;
    }
    if (!draft.brand.trim()) {
      setMessage(
        "Informe a marca para salvar (o cadastro atual exige marca). Sem marca conhecida, use o cadastro avançado e revise antes de ativar.",
      );
      return;
    }
    const cents = parsePriceToCents(draft.price);
    if (cents == null) return;
    setBusy(true);
    try {
      const product = {
        id: slugId(draft.name, draft.barcode),
        name: draft.name.trim(),
        brand: draft.brand.trim(),
        category_slug: draft.departmentSlug,
        category_name: categories.find((c) => c.slug === draft.departmentSlug)?.name ?? null,
        price: cents / 100,
        old_price: null,
        unit: draft.unit,
        emoji: "🛒",
        image_url: draft.photoUrl,
        images: draft.photoUrl ? [draft.photoUrl] : [],
        stock: draft.initialStock.trim() ? Number(draft.initialStock) : null,
        active: true,
        featured: false,
        status: "active",
        ean: draft.barcode.replace(/\D/g, "") || null,
        sale_mode: "unit",
      } as unknown as ProductInput;
      await saveFn({ data: { product, isNew: true } });
      const count = savedCount + 1;
      setSavedCount(count);
      setMessage(
        sequential
          ? `“${draft.name.trim()}” cadastrado (${count} nesta sequência). Rascunho limpo para o próximo — departamento e unidade mantidos.`
          : `“${draft.name.trim()}” cadastrado.`,
      );
      setDraft(
        sequential
          ? {
              ...EMPTY_QUICK_DRAFT,
              departmentSlug: draft.departmentSlug,
              unit: draft.unit,
              brand: draft.brand,
            }
          : EMPTY_QUICK_DRAFT,
      );
      onSaved();
    } catch (e) {
      setMessage(
        e instanceof Error
          ? `Não salvou: ${e.message} O rascunho foi mantido.`
          : "Não salvou. O rascunho foi mantido.",
      );
    } finally {
      setBusy(false);
    }
  };

  const duplicate = () => {
    const source = products.find((p) => p.id === duplicateFrom);
    if (!source) return;
    setDraft({
      name: `${source.name} (cópia)`,
      barcode: "",
      price: source.price == null ? "" : String(Number(source.price)).replace(".", ","),
      departmentSlug: source.category_slug ?? "",
      unit: source.unit ?? "un",
      initialStock: "",
      photoUrl: source.image_url ?? null,
      brand: source.brand ?? "",
    });
    setMessage(
      `Cópia de “${source.name}” no rascunho, sem código de barras nem estoque. Revise nome/preço e salve.`,
    );
  };

  const savePriceTable = async () => {
    const changed = Object.entries(priceEdits).filter(([, v]) => v.trim());
    if (!changed.length) {
      setMessage("Nenhum preço alterado na tabela.");
      return;
    }
    setBusy(true);
    let ok = 0;
    const failed: string[] = [];
    for (const [id, raw] of changed) {
      const row = products.find((p) => p.id === id);
      const cents = parsePriceToCents(raw);
      if (!row || cents == null) {
        failed.push(row?.name ?? id);
        continue;
      }
      try {
        const oldPrice = row.old_price == null ? null : Number(row.old_price);
        await saveFn({
          data: {
            product: {
              ...row,
              price: cents / 100,
              old_price: oldPrice != null && oldPrice > cents / 100 ? oldPrice : null,
            } as unknown as ProductInput,
            isNew: false,
          },
        });
        ok += 1;
      } catch {
        failed.push(row.name);
      }
    }
    setBusy(false);
    setPriceEdits({});
    setMessage(
      failed.length
        ? `${ok} preço(s) atualizado(s); falhou em: ${failed.join(", ")}.`
        : `${ok} preço(s) atualizado(s) na tabela.`,
    );
    onSaved();
  };

  const field = (label: string, el: React.ReactNode) => (
    <label className="block text-sm">
      <span className="mb-1 block font-medium">{label}</span>
      {el}
    </label>
  );

  return (
    <section className="space-y-4" aria-label="Cadastro rápido de produtos">
      <div className={card}>
        <h2 className="font-semibold">Cadastro rápido</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Essencial primeiro: nome, código de barras, preço, departamento, unidade, estoque inicial
          e foto. Os demais campos profissionais ficam no cadastro avançado (Editar). O rascunho é
          salvo automaticamente neste navegador.
        </p>
        <div className="mt-3 grid gap-3 md:grid-cols-3">
          {field(
            "Nome *",
            <input
              className={input}
              value={draft.name}
              onChange={(e) => set("name", e.target.value)}
              placeholder="Ex.: Arroz branco 5 kg"
            />,
          )}
          {field(
            "Código de barras (câmera ou leitor USB)",
            <span className="flex gap-2">
              <input
                className={input}
                inputMode="numeric"
                value={draft.barcode}
                onChange={(e) => set("barcode", e.target.value.replace(/[^\d]/g, ""))}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    setMessage(
                      isValidGtin(draft.barcode)
                        ? `Código ${draft.barcode} válido. Complete nome/preço e salve.`
                        : "Código lido, mas o dígito verificador não confere — confira a etiqueta.",
                    );
                  }
                }}
                placeholder="789..."
                aria-label="Código de barras"
              />
              <button
                type="button"
                className={btn2}
                onClick={() => (cameraOn ? stopCamera() : void startCamera())}
              >
                {cameraOn ? "Fechar câmera" : "Ler com câmera"}
              </button>
            </span>,
          )}
          {field(
            "Preço (R$) *",
            <input
              className={input}
              inputMode="decimal"
              value={draft.price}
              onChange={(e) => set("price", e.target.value)}
              placeholder="12,90"
            />,
          )}
          {field(
            "Departamento *",
            <select
              className={input}
              value={draft.departmentSlug}
              onChange={(e) => set("departmentSlug", e.target.value)}
            >
              <option value="">Escolha...</option>
              {categories.map((c) => (
                <option key={c.slug} value={c.slug}>
                  {c.name}
                </option>
              ))}
            </select>,
          )}
          {field(
            "Unidade",
            <select
              className={input}
              value={draft.unit}
              onChange={(e) => set("unit", e.target.value)}
            >
              <option value="un">unidade (un)</option>
              <option value="pct">pacote (pct)</option>
              <option value="kg">quilo (kg)</option>
            </select>,
          )}
          {field(
            "Estoque inicial (vazio = desconhecido)",
            <input
              className={input}
              inputMode="numeric"
              value={draft.initialStock}
              onChange={(e) => set("initialStock", e.target.value.replace(/[^\d]/g, ""))}
              placeholder="Ex.: 24"
            />,
          )}
          {field(
            "Marca *",
            <input
              className={input}
              value={draft.brand}
              onChange={(e) => set("brand", e.target.value)}
              placeholder="Marca do produto"
            />,
          )}
          <div className="text-sm">
            <span className="mb-1 block font-medium">Foto (câmera ou arquivo)</span>
            <div className="flex flex-wrap items-center gap-2">
              {draft.photoUrl && (
                <img
                  src={draft.photoUrl}
                  alt="Foto do rascunho"
                  className="size-14 rounded-lg border border-border object-cover"
                />
              )}
              <label className={`${btn2} cursor-pointer`}>
                {draft.photoUrl ? "Trocar foto" : "Enviar foto"}
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  capture="environment"
                  className="sr-only"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void uploadPhoto(f);
                    e.target.value = "";
                  }}
                />
              </label>
              {draft.photoUrl && (
                <button type="button" className={btn2} onClick={() => set("photoUrl", null)}>
                  Remover foto
                </button>
              )}
            </div>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={sequential}
              onChange={(e) => setSequential(e.target.checked)}
            />
            Cadastro sequencial (salvar e já abrir o próximo)
          </label>
        </div>

        {cameraOn && (
          <div className="mt-3">
            <video
              ref={videoRef}
              className="max-h-64 w-full rounded-lg bg-black object-cover"
              playsInline
              muted
              aria-label="Câmera para ler código de barras"
            />
            <p className="mt-1 text-xs text-muted-foreground">
              Aponte para o código de barras da embalagem.
            </p>
          </div>
        )}

        {validation.errors.length > 0 && (
          <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-destructive">
            {validation.errors.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        )}
        {validation.warnings.length > 0 && (
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-amber-700 dark:text-amber-400">
            {validation.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        )}
        {message && (
          <p role="status" className="mt-3 text-sm font-medium">
            {message}
          </p>
        )}
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" className={btn} disabled={busy} onClick={() => void saveQuick()}>
            {busy ? "Salvando..." : sequential ? "Salvar e cadastrar próximo" : "Salvar produto"}
          </button>
          <button
            type="button"
            className={btn2}
            onClick={() => {
              setDraft(EMPTY_QUICK_DRAFT);
              setMessage("Rascunho limpo.");
            }}
          >
            Limpar rascunho
          </button>
        </div>

        <div className="mt-4 flex flex-wrap items-end gap-2 border-t border-border pt-3">
          <label className="min-w-56 flex-1 text-sm">
            <span className="mb-1 block font-medium">Duplicar produto existente</span>
            <select
              className={input}
              value={duplicateFrom}
              onChange={(e) => setDuplicateFrom(e.target.value)}
            >
              <option value="">Escolha o produto...</option>
              {products.slice(0, 500).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <button type="button" className={btn2} disabled={!duplicateFrom} onClick={duplicate}>
            Duplicar para o rascunho
          </button>
        </div>
      </div>

      <div className={card}>
        <h3 className="font-semibold">Edição rápida de preços</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          Altere só os preços que mudaram e salve a tabela. Cada mudança entra no histórico de
          preços (migration 0038).
        </p>
        <input
          className={`${input} mt-3 max-w-sm`}
          value={priceSearch}
          onChange={(e) => setPriceSearch(e.target.value)}
          placeholder="Buscar na tabela..."
          aria-label="Buscar produto na tabela de preços"
        />
        <div className="mt-3 max-h-80 overflow-auto rounded-lg border border-border">
          <table className="w-full text-sm">
            <thead className="bg-muted text-left">
              <tr>
                <th scope="col" className="p-2">
                  Produto
                </th>
                <th scope="col" className="p-2">
                  Preço atual
                </th>
                <th scope="col" className="p-2">
                  Novo preço (R$)
                </th>
                <th scope="col" className="p-2">
                  Histórico
                </th>
              </tr>
            </thead>
            <tbody>
              {products
                .filter(
                  (p) =>
                    !priceSearch.trim() ||
                    p.name.toLowerCase().includes(priceSearch.trim().toLowerCase()),
                )
                .slice(0, 50)
                .map((p) => (
                  <tr key={p.id} className="border-t border-border">
                    <td className="p-2">{p.name}</td>
                    <td className="p-2">
                      {p.price == null
                        ? "—"
                        : Number(p.price).toLocaleString("pt-BR", {
                            style: "currency",
                            currency: "BRL",
                          })}
                    </td>
                    <td className="p-2">
                      <input
                        className={`${input} w-28`}
                        inputMode="decimal"
                        value={priceEdits[p.id] ?? ""}
                        placeholder="sem alteração"
                        aria-label={`Novo preço de ${p.name}`}
                        onChange={(e) =>
                          setPriceEdits((prev) => ({ ...prev, [p.id]: e.target.value }))
                        }
                      />
                    </td>
                    <td className="p-2">
                      <button
                        type="button"
                        className={btn2}
                        onClick={() => setHistoryProductId(p.id)}
                      >
                        Ver
                      </button>
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
        <button
          type="button"
          className={`${btn} mt-3`}
          disabled={busy}
          onClick={() => void savePriceTable()}
        >
          Salvar preços alterados
        </button>
        {historyProductId && (
          <div className="mt-3 rounded-lg border border-border p-3 text-sm">
            <p className="font-semibold">
              Histórico de preços — {products.find((p) => p.id === historyProductId)?.name}
            </p>
            {historyQuery.isLoading ? (
              <p className="mt-1 text-muted-foreground">Carregando histórico...</p>
            ) : !historyQuery.data?.available ? (
              <p className="mt-1 text-muted-foreground">
                Histórico requer a migration 0038, ainda não aplicada neste ambiente. Nenhum
                reajuste anterior é inventado.
              </p>
            ) : historyQuery.data.entries.length === 0 ? (
              <p className="mt-1 text-muted-foreground">
                Nenhuma mudança de preço registrada desde a ativação do histórico.
              </p>
            ) : (
              <>
                <p className="mt-1 text-muted-foreground">
                  Último reajuste:{" "}
                  {lastPriceChangePercent(historyQuery.data.entries)?.toLocaleString("pt-BR") ??
                    "—"}
                  %
                </p>
                <ul className="mt-2 space-y-1">
                  {historyQuery.data.entries.map((entry, i) => (
                    <li key={`${entry.changedAt}-${i}`}>
                      {new Date(entry.changedAt).toLocaleString("pt-BR")}:{" "}
                      {entry.oldPriceCents == null
                        ? "—"
                        : (entry.oldPriceCents / 100).toLocaleString("pt-BR", {
                            style: "currency",
                            currency: "BRL",
                          })}{" "}
                      →{" "}
                      {(entry.newPriceCents / 100).toLocaleString("pt-BR", {
                        style: "currency",
                        currency: "BRL",
                      })}
                      {entry.variantId ? ` (variação ${entry.variantId})` : ""} · {entry.source}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        )}
      </div>

      <div className={card}>
        <h3 className="font-semibold">Cadastros incompletos ({incomplete.length} no recorte)</h3>
        {incomplete.length === 0 ? (
          <p className="mt-1 text-sm text-muted-foreground">
            Nenhum cadastro incompleto no recorte carregado.
          </p>
        ) : (
          <ul className="mt-2 divide-y divide-border text-sm">
            {incomplete.map(({ product, issues }) => (
              <li key={product.id} className="flex flex-wrap items-center gap-2 py-2">
                <span className="min-w-0 flex-1">
                  <strong>{product.name}</strong>{" "}
                  <span className="text-muted-foreground">{issues.join(", ")}</span>
                </span>
                <button
                  type="button"
                  className={btn2}
                  onClick={() => {
                    const row = products.find((p) => p.id === product.id);
                    if (row) onOpenAdvanced(row);
                  }}
                >
                  Completar no avançado
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
