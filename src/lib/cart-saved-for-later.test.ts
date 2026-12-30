import { describe, expect, it } from "vitest";
import type { Product } from "@/data/products";
import {
  moveSavedLineToCart,
  parseSavedForLater,
  pendingCartLines,
  removeSavedLine,
  saveLineForLater,
  savedForLaterStorageKey,
  serializeSavedForLater,
  type CartLine,
} from "./cart-core";

const line = (id: string, qty = 1): CartLine => ({ id, qty, seenPrice: 10 });

describe("salvar para depois (Etapa 09)", () => {
  it("chave de armazenamento é por dono: visitante, conta A e conta B não se misturam", () => {
    expect(savedForLaterStorageKey(null)).not.toBe(savedForLaterStorageKey("a"));
    expect(savedForLaterStorageKey("a")).not.toBe(savedForLaterStorageKey("b"));
  });

  it("move do carrinho para salvos e de volta somando quantidade", () => {
    const saved = saveLineForLater([line("p1", 2), line("p2")], [], "p1::unit", new Date(0));
    // cartLineKey usa id::variante::modo
    const moved = saveLineForLater([line("p1", 2), line("p2")], [], "p1::::unit", new Date(0));
    expect(saved.moved).toBe(false);
    expect(moved.moved).toBe(true);
    expect(moved.lines.map((l) => l.id)).toEqual(["p2"]);
    expect(moved.saved[0]).toMatchObject({ id: "p1", qty: 2 });

    const back = moveSavedLineToCart([line("p1", 1)], moved.saved, "p1::::unit");
    expect(back.moved).toBe(true);
    expect(back.lines).toEqual([expect.objectContaining({ id: "p1", qty: 3 })]);
    expect(back.saved).toEqual([]);
    expect(removeSavedLine(moved.saved, "p1::::unit")).toEqual([]);
  });

  it("parse tolerante e roundtrip da lista salva", () => {
    const raw = serializeSavedForLater([{ ...line("p1", 2), savedAt: "2026-12-30T00:00:00.000Z" }]);
    expect(parseSavedForLater(raw)).toEqual([
      expect.objectContaining({ id: "p1", qty: 2, savedAt: "2026-12-30T00:00:00.000Z" }),
    ]);
    expect(parseSavedForLater("lixo")).toEqual([]);
    expect(parseSavedForLater(null)).toEqual([]);
  });

  it("item não confirmado fica pendente visível; ausência confirmada não", () => {
    const known = { id: "p1" } as Product;
    const byId = (id: string) => (id === "p1" ? known : undefined);
    const pending = pendingCartLines(
      [line("p1"), line("p2"), line("p3")],
      byId,
      (id) => id === "p3",
    );
    expect(pending.map((l) => l.id)).toEqual(["p2"]);
  });
});
