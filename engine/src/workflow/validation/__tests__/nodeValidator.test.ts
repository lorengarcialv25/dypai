import { describe, expect, it } from "bun:test";
import { TelegramNode } from "../../nodes/telegram";
import { validateNode } from "../nodeValidator";

describe("validateNode — polymorphic operation selectors", () => {
  it("accepts telegram_send_message when resource is Mensaje", () => {
    const errors = validateNode(
      {
        id: "tg1",
        node_type: "telegram",
        parameters: {
          credential_id: "00000000-0000-4000-8000-000000000001",
          resource: "Mensaje",
          operation: "telegram_send_message",
          chatId: "123",
          text: "Hola",
        },
      },
      TelegramNode,
      new Set(["tg1"]),
      new Set(),
    );

    expect(errors.filter((e) => e.error === "invalid_operation")).toEqual([]);
  });

  it("accepts telegram_send_photo when resource is Multimedia", () => {
    const errors = validateNode(
      {
        id: "tg2",
        node_type: "telegram",
        parameters: {
          credential_id: "00000000-0000-4000-8000-000000000001",
          resource: "Multimedia",
          operation: "telegram_send_photo",
          chatId: "123",
          photo: "https://example.com/a.jpg",
        },
      },
      TelegramNode,
      new Set(["tg2"]),
      new Set(),
    );

    expect(errors.filter((e) => e.error === "invalid_operation")).toEqual([]);
  });

  it("rejects unknown telegram operations", () => {
    const errors = validateNode(
      {
        id: "tg3",
        node_type: "telegram",
        parameters: {
          credential_id: "00000000-0000-4000-8000-000000000001",
          resource: "Mensaje",
          operation: "telegram_nonexistent",
          chatId: "123",
          text: "Hola",
        },
      },
      TelegramNode,
      new Set(["tg3"]),
      new Set(),
    );

    expect(errors.some((e) => e.error === "invalid_operation")).toBe(true);
  });
});
