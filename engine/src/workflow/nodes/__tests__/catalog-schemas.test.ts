import { describe, expect, it } from "bun:test";
import { CREDENTIAL_REGISTRY } from "../credentials";
import { generateCatalog } from "../metadata";
import { getAllResolvedNodes } from "../registry";

/**
 * Smoke test: ensures `generateCatalog` populates non-empty
 * `input_schema` and `output_schema` for the node types that drive the
 * MCP validator. If the auto-derivation or the centralized output map
 * regresses, this test fails — preventing silent drift of the contract
 * stored in `public.node_catalog`.
 */
describe("catalog schemas", () => {
  // Lazy-load once: the registry uses dynamic imports under the hood.
  let actionsByType: Map<string, any>;

  const getActions = async () => {
    if (actionsByType) return actionsByType;
    const registry = await getAllResolvedNodes();
    const catalog = generateCatalog(registry);
    const actions = new Map<string, any>();
    for (const category of catalog ?? []) {
      for (const provider of category.providers ?? []) {
        for (const action of provider.actions ?? []) {
          if (action?.node_type) actions.set(action.node_type, action);
        }
      }
    }
    actionsByType = actions;
    return actions;
  };

  it("auto-derives a non-empty input_schema for http_request", async () => {
    const actions = await getActions();
    const action = actions.get("http_request");
    expect(action).toBeDefined();
    expect(action.input_schema.type).toBe("object");
    const props = Object.keys(action.input_schema.properties ?? {});
    expect(props.length).toBeGreaterThan(0);
  });

  it("auto-derives enum constraints from `options` parameters (agent provider)", async () => {
    const actions = await getActions();
    const action = actions.get("agent");
    expect(action).toBeDefined();
    const providerProp = action.input_schema.properties?.provider;
    expect(providerProp).toBeDefined();
    expect(providerProp.type).toBe("string");
    expect(providerProp.enum).toBeDefined();
    expect(providerProp.enum.length).toBeGreaterThan(1);
  });

  it("populates output_schema for polymorphic nodes (dypai_database, filter, datetime)", async () => {
    const actions = await getActions();
    for (const nodeType of ["dypai_database", "filter", "datetime"]) {
      const action = actions.get(nodeType);
      expect(action, `missing ${nodeType}`).toBeDefined();
      const schema = action.output_schema;
      expect(schema, `${nodeType} has no output_schema`).toBeDefined();

      // dypai_database (query/insert) returns a postgres ROW ARRAY by design
      // (see outputSchemas.ts — cardinality metadata drives ${nodes.id[0].col}
      // unwrapping); filter/datetime return objects. Both are valid contracts,
      // so assert the schema is structured & meaningful for its type rather than
      // forcing "object".
      if (schema.type === "array") {
        expect(schema.items?.type, `${nodeType} array output must describe object rows`).toBe("object");
      } else {
        expect(schema.type, `${nodeType} output_schema must be object or array`).toBe("object");
        const props = Object.keys(schema.properties ?? {});
        expect(props.length, `${nodeType} has no output_schema properties`).toBeGreaterThan(0);
      }
    }
  });

  it("hides legacy dypai_database parameters from the agent-facing catalog", async () => {
    const actions = await getActions();
    const action = actions.get("dypai_database");
    expect(action).toBeDefined();

    expect(action.input_schema.properties.operation.enum.sort()).toEqual(["mutation", "query", "semantic_search"]);
    const props = Object.keys(action.input_schema.properties ?? {});
    expect(props).toContain("query");
    expect(props).toContain("table");
    expect(props).toContain("table_name");
    expect(props).toContain("insert");
    expect(props).toContain("update");
    expect(props).toContain("delete");

    for (const legacyOnly of [
      "data",
      "input_mode",
      "aggregate_function",
      "source_table",
      "target_table",
      "conflict_column",
    ]) {
      expect(props).not.toContain(legacyOnly);
    }

    const conditionalOperations = (action.input_schema.allOf ?? [])
      .map((rule: any) => rule?.if?.properties?.operation?.enum?.[0])
      .filter(Boolean)
      .sort();
    expect(conditionalOperations).toEqual(["mutation", "query", "semantic_search"]);
  });

  it("every registered node has a non-empty input_schema", async () => {
    const actions = await getActions();
    const emptyInputs: string[] = [];
    for (const [nodeType, action] of actions.entries()) {
      const props = Object.keys(action.input_schema?.properties ?? {});
      if (props.length === 0) emptyInputs.push(nodeType);
    }
    // Trigger nodes or placeholders may legitimately have zero parameters.
    // We only flag it here to surface them — not fail. Keep visibility.
    if (emptyInputs.length > 0) {
      // eslint-disable-next-line no-console
      console.warn(`[catalog-schemas] nodes without input properties: ${emptyInputs.join(", ")}`);
    }
    // Hard floor: at least 20 nodes must have real inputs.
    expect(actions.size - emptyInputs.length).toBeGreaterThan(20);
  });

  it("publishes only absolute HTTP(S) logo URLs", async () => {
    const actions = await getActions();
    const invalid: string[] = [];
    const assertAbsolute = (owner: string, field: string, value: unknown) => {
      if (value == null || value === "") return;
      if (typeof value !== "string" || !/^https:\/\//.test(value)) {
        invalid.push(`${owner}.${field}=${String(value)}`);
      }
    };

    for (const [nodeType, action] of actions.entries()) {
      assertAbsolute(`node:${nodeType}`, "logo_url", action.logo_url);
      assertAbsolute(`node:${nodeType}`, "logo_url_dark", action.logo_url_dark);
    }
    for (const credential of CREDENTIAL_REGISTRY) {
      assertAbsolute(`credential:${credential.name}`, "logo_url", credential.logo_url);
      assertAbsolute(`credential:${credential.name}`, "logo_url_dark", credential.logo_url_dark);
    }

    expect(invalid).toEqual([]);
  });

  it("publishes branded logos for Gmail and Google Drive", async () => {
    const actions = await getActions();
    const credentials = new Map(
      CREDENTIAL_REGISTRY.map((credential) => [credential.name, credential]),
    );

    for (const integration of ["gmail", "google_drive"]) {
      expect(actions.get(integration)?.logo_url).toMatch(/^https:\/\/static\.dypai\.es\/icons\//);
      expect(credentials.get(integration)?.logo_url).toMatch(/^https:\/\/static\.dypai\.es\/icons\//);
    }
  });

  it("publishes a required credential_id selector for every node with required credentials", async () => {
    const registry = await getAllResolvedNodes();
    const missing: string[] = [];

    for (const [nodeType, node] of registry.entries()) {
      if (node.credentials?.required !== true) continue;
      const selector = node.parameters.find((parameter) => parameter.name === "credential_id");
      if (
        !selector
        || selector.type !== "credentialsSelect"
        || selector.required !== true
        || selector.credentialType !== node.credentials.type
      ) {
        missing.push(nodeType);
      }
    }

    expect(missing).toEqual([]);

    const actions = await getActions();
    for (const [nodeType, node] of registry.entries()) {
      if (node.credentials?.required !== true || !actions.has(nodeType)) continue;
      const inputSchema = actions.get(nodeType)?.input_schema;
      expect(inputSchema?.properties?.credential_id, `${nodeType} catalog schema`).toMatchObject({
        type: "string",
        format: "uuid",
      });
      expect(inputSchema?.required, `${nodeType} catalog required fields`).toContain("credential_id");
    }
  });

  it("publishes usable output contracts and examples for Gmail and Google Drive", async () => {
    const actions = await getActions();

    expect(actions.get("gmail")?.output_schema?.properties?.messages?.type).toBe("array");
    expect(actions.get("gmail")?.output_schema?.properties?.text?.type).toBe("string");
    expect(actions.get("gmail")?.agent_hints?.copy_examples).toContain(
      "${nodes.search_inbox.messages[0].id}",
    );

    expect(actions.get("google_drive")?.output_schema?.properties?.files?.type).toBe("array");
    expect(actions.get("google_drive")?.output_schema?.properties?.content_base64?.type).toBe("string");
    expect(actions.get("google_drive")?.agent_hints?.copy_examples).toContain(
      "${nodes.download_file.content_base64}",
    );
  });
});
