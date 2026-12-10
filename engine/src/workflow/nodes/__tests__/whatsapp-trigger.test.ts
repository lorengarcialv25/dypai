import { describe, expect, it } from "bun:test";
import { WhatsAppTriggerNode } from "../whatsapp/trigger";
import { mockContext } from "./helpers";

describe("WhatsApp Trigger Node", () => {
  it("normalizes Meta Cloud API text messages", async () => {
    const ctx = mockContext({}, {
      initialData: {
        object: "whatsapp_business_account",
        entry: [{
          changes: [{
            field: "messages",
            value: {
              metadata: {
                display_phone_number: "15551230000",
                phone_number_id: "1234567890",
              },
              contacts: [{ profile: { name: "Ana" }, wa_id: "34611111111" }],
              messages: [{
                from: "34611111111",
                id: "wamid.test",
                timestamp: "1710000000",
                type: "text",
                text: { body: "Hola, quiero una cita" },
              }],
            },
          }],
        }],
      },
    });

    const result = await WhatsAppTriggerNode.run(ctx);

    expect(result.success).toBe(true);
    expect(result.output.channel).toBe("whatsapp");
    expect(result.output.provider).toBe("meta");
    expect(result.output.event_type).toBe("message");
    expect(result.output.phone_number_id).toBe("1234567890");
    expect(result.output.from).toBe("34611111111");
    expect(result.output.message_id).toBe("wamid.test");
    expect(result.output.body).toBe("Hola, quiero una cita");
  });

  it("normalizes delivery status webhooks", async () => {
    const ctx = mockContext({}, {
      initialData: {
        entry: [{
          changes: [{
            value: {
              metadata: { display_phone_number: "15551230000" },
              statuses: [{
                id: "wamid.status",
                recipient_id: "34611111111",
                status: "delivered",
                timestamp: "1710000001",
              }],
            },
          }],
        }],
      },
    });

    const result = await WhatsAppTriggerNode.run(ctx);

    expect(result.output.event_type).toBe("status");
    expect(result.output.from).toBe("34611111111");
    expect(result.output.message_id).toBe("wamid.status");
    expect(result.output.type).toBe("delivered");
  });

  it("declares passive manual registration for MVP", async () => {
    expect(WhatsAppTriggerNode.type).toBe("whatsapp_trigger");
    expect(WhatsAppTriggerNode.is_trigger).toBe(true);
    expect(WhatsAppTriggerNode.requires_registration).toBe(false);

    const result = await WhatsAppTriggerNode.activate();
    expect(result.mode).toBe("manual_meta_webhook");
  });
});
