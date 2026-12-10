import { describe, expect, it } from "bun:test";
import { WorkflowContext } from "../../context";
import { stepExecutor } from "../../stepExecutor";
import { assertLearnedNode } from "../../readOnlyDatabase";
import { generateCapabilityCatalog } from "../capabilityCatalog";
import { getAllResolvedNodes, resolveNode } from "../registry";

describe("pdf_render through the real step executor", () => {
  it("template/header/footer reach the node LITERALLY; data resolves refs", async () => {
    const template = "<h1>{{factura.numero}}</h1>${input.x}{{#each lineas}}<p>{{this}}</p>{{/each}}{% if a %}x{% endif %}";
    const header = "<div>${input.x} {{empresa}}</div>";
    const footer = "<span class=\"pageNumber\"></span>/${nodes.prev.n}";
    const context = new WorkflowContext(
      { x: "<script>alert(1)</script>" },
      { id: "user_1", role: "authenticated", execution_id: "exec-1" },
      { debug: true },
    );

    // No verified project config in this test ⇒ the node fails closed (PDF_DISABLED)
    // after the executor resolved its parameters, which is what we inspect.
    await expect(stepExecutor.executeStep({
      id: "pdf",
      node_type: "pdf_render",
      parameters: {
        operation: "render_html",
        template,
        header_template: header,
        footer_template: footer,
        data: { x: "${input.x}", literal: "{{x}}" },
        output_bucket: "docs",
      },
    }, context)).rejects.toThrow("PDF_DISABLED");

    const received = context.nodesInputs.pdf;
    expect(received.template).toBe(template);
    expect(received.header_template).toBe(header);
    expect(received.footer_template).toBe(footer);
    expect(received.data).toEqual({ x: "<script>alert(1)</script>", literal: "{{x}}" });
  });
});

describe("pdf_render in the capability catalog", () => {
  it("publishes dypai.pdf.renderHtml bound to pdf_render/render_html", async () => {
    const catalog = generateCapabilityCatalog(await getAllResolvedNodes());
    const group = catalog.groups.find((candidate) => candidate.id === "dypai.pdf");
    expect(group).toBeDefined();
    expect(group?.namespace).toBe("dypai");
    expect(group?.resource).toBe("pdf");
    expect(group?.category).toBe("documents");
    expect(group?.operations).toHaveLength(1);

    const operation = group!.operations[0];
    expect(operation.id).toBe("dypai.pdf.renderHtml");
    expect(operation.operation).toBe("renderHtml");
    expect(operation.engine_binding).toEqual({ node_type: "pdf_render", operation: "render_html" });
    expect(operation.side_effects).toEqual(["storage.write"]);
    expect(operation.required_credentials).toBeUndefined();

    const input = operation.input_schema as any;
    expect(Object.keys(input.properties).sort()).toEqual([
      "assets", "currency", "data", "document_key", "filename", "footer_template", "header_template",
      "landscape", "locale", "margin_mm", "output_bucket", "paper", "required", "signed_url", "template", "timezone",
    ]);
    expect([...input.required].sort()).toEqual(["output_bucket", "template"]);
    expect(input.properties.required).toMatchObject({ type: "array", items: { type: "string" } });
    expect(input.properties.paper.enum).toEqual(["A4", "Letter"]);
    expect(input.properties.data.type).toBe("object");

    const output = operation.output_schema as any;
    expect(output.required).toEqual(["ok", "bucket", "path", "filename", "size_bytes", "pages", "sha256", "reused"]);
    expect(output.properties.signed_url.type).toBe("string");
  });

  it("declares template/header/footer as raw render mode", async () => {
    const node = await resolveNode("pdf_render");
    const raw = node!.parameters.filter((parameter) => parameter.renderMode === "raw").map((parameter) => parameter.name);
    expect(raw).toEqual(["template", "header_template", "footer_template"]);
    expect(node!.callableByAgent).toBe(false);
  });
});

describe("pdf_render in learned capabilities", () => {
  it("is refused for learned read and write effects", () => {
    for (const effect of ["read", "write"] as const) {
      expect(() => assertLearnedNode(effect, "pdf_render", { operation: "render_html", template: "x" })).toThrow();
    }
  });
});
