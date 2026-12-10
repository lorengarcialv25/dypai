import { describe, expect, test } from "bun:test";
import { getAllResolvedNodes } from "../registry";
import { generateCapabilityCatalog } from "../capabilityCatalog";

describe("generateCapabilityCatalog", () => {
  test("a credential-taking node names its credential type", async () => {
    const registry = await getAllResolvedNodes();
    const catalog = generateCapabilityCatalog(registry);

    const http = catalog.groups.find((group) => group.id === "dypai.http");
    expect(http?.provider).toBe("HTTP Request");
    expect(http?.operations[0]?.required_credentials).toEqual(["http_request"]);

    // `dypai.http` is built by its own function because its `operation`
    // parameter is flattened away, and being bespoke it stopped copying what
    // the generic builder carries. Assert the rule for every group instead of
    // for this one node, so the next bespoke builder cannot drop it quietly:
    // an operation the agent cannot see a credential for is one it guesses.
    const missing: string[] = [];
    for (const group of catalog.groups) {
      for (const operation of group.operations) {
        const credentials = registry.get(operation.engine_binding.node_type)?.credentials;
        const declared = credentials?.required === false ? undefined : credentials?.type;
        if (declared && !operation.required_credentials?.includes(declared)) {
          missing.push(`${operation.id} needs ${declared}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });


  test("builds grouped capabilities from engine registry", async () => {
    const registry = await getAllResolvedNodes();
    const catalog = generateCapabilityCatalog(registry);

    expect(catalog.version).toBe("capability-catalog.v1");
    expect(catalog.groups.some((group) => group.id === "dypai.db")).toBe(true);
    expect(catalog.groups.some((group) => group.id === "dypai.http")).toBe(true);
    expect(catalog.groups.some((group) => group.id.startsWith("stripe."))).toBe(true);

    const checkout = catalog.groups.find((group) => group.id === "stripe.checkout");
    expect(checkout?.operations.some((operation) =>
      operation.engine_binding.operation === "stripe_create_checkout_session",
    )).toBe(true);

    const managedCheckout = checkout?.operations.find(operation => operation.engine_binding.operation === "stripe_create_checkout_session");
    expect(managedCheckout?.required_credentials).toEqual([]);
    expect(managedCheckout?.input_schema.properties).toHaveProperty("connection");
    expect(managedCheckout?.input_schema.properties).toHaveProperty("environment");

    const telegram = catalog.groups.find((group) => group.id === "telegram.messages");
    expect(telegram?.operations.some((operation) =>
      operation.engine_binding.operation === "telegram_send_message",
    )).toBe(true);
    expect(telegram?.operations.some((operation) =>
      operation.engine_binding.operation === "telegram_delete_message",
    )).toBe(true);

    const operations = catalog.groups.flatMap((group) => group.operations);
    expect(operations.length).toBeGreaterThan(100);
    for (const operation of operations) {
      expect(operation.examples?.length, `${operation.id} has no example`).toBeGreaterThanOrEqual(1);
    }

    const gmail = catalog.groups.find((group) => group.id === "google.gmail");
    expect(gmail?.operations.find((operation) => operation.operation === "searchMessages")?.examples)
      .toContainEqual(expect.objectContaining({ query: "is:unread" }));

    const drive = catalog.groups.find((group) => group.id === "google.drive");
    expect(drive?.operations.find((operation) => operation.operation === "downloadFile")?.examples)
      .toContainEqual(expect.objectContaining({ file_id: "${nodes.list_drive_files.files[0].id}" }));

    const calendar = catalog.groups.find((group) => group.id === "google.calendar");
    expect(calendar?.operations.find((operation) => operation.operation === "eventCreate")?.examples)
      .toContainEqual(expect.objectContaining({ resource: "event", send_updates: "all" }));

    const salesforce = catalog.groups.find((group) => group.id === "salesforce");
    expect(salesforce?.operations.find((operation) => operation.operation === "recordCreate")?.examples)
      .toContainEqual(expect.objectContaining({ sobject: "Lead" }));
  });
});
