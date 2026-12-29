import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  AdminCard,
  AdminEmpty,
  AdminError,
  AdminLoading,
  BulkBar,
  ConfirmDialog,
  FilterBar,
  Pagination,
  clampPage,
  pageWindow,
} from "./admin-ui";

describe("paginação pura (Fase 28)", () => {
  it("clampPage prende nos limites e tolera inválidos", () => {
    expect(clampPage(0, 5)).toBe(1);
    expect(clampPage(-3, 5)).toBe(1);
    expect(clampPage(99, 5)).toBe(5);
    expect(clampPage(3, 5)).toBe(3);
    expect(clampPage(Number.NaN, 5)).toBe(1);
    expect(clampPage(2, 0)).toBe(1);
  });

  it("pageWindow mostra primeira, última e vizinhas com reticências", () => {
    expect(pageWindow(1, 1)).toEqual([1]);
    expect(pageWindow(2, 5)).toEqual([1, 2, 3, 4, 5]);
    expect(pageWindow(10, 20)).toEqual([1, "ellipsis", 9, 10, 11, "ellipsis", 20]);
    expect(pageWindow(1, 20)).toEqual([1, 2, "ellipsis", 20]);
    expect(pageWindow(20, 20)).toEqual([1, "ellipsis", 19, 20]);
    expect(pageWindow(4, 7)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });
});

describe("Pagination", () => {
  it("limites: anterior desabilitado na 1ª, próxima na última, aria-current", () => {
    const onChange = vi.fn();
    const { rerender } = render(<Pagination page={1} total={5} onChange={onChange} />);
    expect(screen.getByRole("button", { name: "Página anterior" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Página 1" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    fireEvent.click(screen.getByRole("button", { name: "Próxima página" }));
    expect(onChange).toHaveBeenCalledWith(2);

    rerender(<Pagination page={5} total={5} onChange={onChange} />);
    expect(screen.getByRole("button", { name: "Próxima página" })).toBeDisabled();
    expect(screen.getByText("Página 5 de 5")).toBeInTheDocument();
  });

  it("página fora do intervalo é presa e total ≤ 1 não renderiza", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <Pagination page={99} total={3} totalItems={57} pageSize={20} onChange={onChange} />,
    );
    expect(screen.getByText(/41–57 de 57 · Página 3 de 3/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Próxima página" })).toBeDisabled();
    rerender(<Pagination page={1} total={1} onChange={onChange} />);
    expect(screen.queryByRole("navigation", { name: "Paginação" })).not.toBeInTheDocument();
  });
});

describe("estados e barras", () => {
  it("AdminCard, AdminEmpty, AdminError com retry e AdminLoading acessível", () => {
    const onRetry = vi.fn();
    render(
      <>
        <AdminCard title="Pedidos" description="Hoje" actions={<button>Exportar</button>}>
          conteúdo
        </AdminCard>
        <AdminEmpty title="Sem pedidos" description="Ajuste o filtro." />
        <AdminError message="Falha de rede" onRetry={onRetry} />
        <AdminLoading label="Carregando pedidos…" />
      </>,
    );
    expect(screen.getByRole("heading", { name: "Pedidos" })).toBeInTheDocument();
    expect(screen.getByText("Sem pedidos")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Falha de rede");
    fireEvent.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(onRetry).toHaveBeenCalledOnce();
    expect(screen.getByRole("status")).toHaveAttribute("aria-busy", "true");
    expect(screen.getByText("Carregando pedidos…")).toBeInTheDocument();
  });

  it("BulkBar some com 0, pluraliza e limpa; FilterBar conta filtros", () => {
    const onClear = vi.fn();
    const { rerender } = render(
      <BulkBar count={0} onClear={onClear}>
        <button>Arquivar</button>
      </BulkBar>,
    );
    expect(screen.queryByText(/selecionado/)).not.toBeInTheDocument();
    rerender(
      <BulkBar count={1} onClear={onClear}>
        <button>Arquivar</button>
      </BulkBar>,
    );
    expect(screen.getByText("1 item selecionado")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Limpar seleção/ }));
    expect(onClear).toHaveBeenCalledOnce();

    render(
      <FilterBar onClear={onClear} activeCount={2}>
        <input aria-label="Buscar" />
      </FilterBar>,
    );
    expect(screen.getByRole("button", { name: /Limpar filtros/ })).toHaveTextContent("2");
  });
});

describe("ConfirmDialog", () => {
  it("foco inicial no Cancelar, Escape fecha sem confirmar", async () => {
    const onConfirm = vi.fn();
    const onOpenChange = vi.fn();
    render(
      <ConfirmDialog
        open
        onOpenChange={onOpenChange}
        title="Excluir produto?"
        description="Não dá para desfazer."
        confirmLabel="Excluir"
        onConfirm={onConfirm}
      />,
    );
    const cancel = await screen.findByRole("button", { name: "Cancelar" });
    await waitFor(() => expect(cancel).toHaveFocus());
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("confirmar chama onConfirm e fecha; requireText trava até digitar", async () => {
    const onConfirm = vi.fn(async () => {});
    const onOpenChange = vi.fn();
    render(
      <ConfirmDialog
        open
        onOpenChange={onOpenChange}
        title="Apagar tudo?"
        confirmLabel="Apagar"
        requireText="APAGAR"
        onConfirm={onConfirm}
      />,
    );
    const confirm = await screen.findByRole("button", { name: "Apagar" });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/Digite/), { target: { value: "APAGAR" } });
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    await waitFor(() => expect(onConfirm).toHaveBeenCalledOnce());
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it("onConfirm que lança mantém o diálogo aberto", async () => {
    const onOpenChange = vi.fn();
    render(
      <ConfirmDialog
        open
        onOpenChange={onOpenChange}
        title="Excluir?"
        confirmLabel="Excluir"
        onConfirm={async () => {
          throw new Error("falhou");
        }}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Excluir" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Excluir" })).toBeEnabled());
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });
});
