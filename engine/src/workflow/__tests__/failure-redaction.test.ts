import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { WorkflowContext } from "../context";
import { GraphScheduler } from "../graphScheduler";
import { Orchestrator } from "../orchestrator";
import { debugEventBus } from "../../core/debugEventBus";
import { telemetry } from "../../core/telemetry";

/**
 * DYP-348, segunda parte: los secretos no salen tampoco por los caminos de
 * FALLO — mensaje de error, msg del evento, stack, telemetry.error_message,
 * metadata.stack ni el error que sube al llamante. Un proveedor que devuelve
 * la URL con el token dentro del mensaje de error lo filtraba entero.
 */
const TOKEN = "sk_live_9f8e7d6c5b4a3210";

function throwingGraph() {
  return {
    id: "wf-redact",
    nodes: [
      {
        id: "js",
        node_type: "javascript_code",
        parameters: {
          code: `function main(data) { throw new Error("upstream rejected https://api.example.com/x?key=${TOKEN} (401)"); }`,
          input_data: {},
        },
      },
    ],
    edges: [],
    // El orquestador lo pone por defecto; el scheduler a pelo no, y sin él
    // el fallo no sube (sigue con el siguiente nodo).
    on_error: "stop" as const,
  };
}

const spies: Array<{ mockRestore: () => void }> = [];
afterEach(() => {
  while (spies.length) spies.pop()!.mockRestore();
});

describe("redacción en los caminos de fallo (DYP-348)", () => {
  it("redaction preserves a child's typed cause through the real scheduler", async () => {
    spies.push(spyOn(debugEventBus, "emit").mockResolvedValue(undefined as any));
    const graph = throwingGraph();
    graph.nodes[0]!.parameters.code = `function main() {
      throw Object.assign(new Error("child timeout ${TOKEN}"), {
        code: "EXPECT_FAILED", reason_code: "expect_failed",
        expect_result: { passed: false, evaluated: 1, failures: [{ id: "child", message: "${TOKEN}", reason: "predicate_false" }] }
      });
    }`;
    const ctx = new WorkflowContext({}, { id: "u1", role: "authenticated", execution_id: "cause-redaction" });
    ctx.projectSecrets = { STRIPE_KEY: TOKEN };
    ctx.secretsLoaded = true;
    let thrown: any;
    try { await new GraphScheduler(graph, ctx).run(); } catch (error) { thrown = error; }
    expect(thrown.name).toBe("CodeSandboxError");
    expect(thrown.cause.code).toBe("EXPECT_FAILED");
    expect(thrown.cause.expect_result.failures[0].message).toBe("[secret:STRIPE_KEY]");
    expect(JSON.stringify({ message: thrown.message, stack: thrown.stack, cause: thrown.cause })).not.toContain(TOKEN);
  });

  it("scheduler: el error que sube y el evento node_failed salen sin el secreto", async () => {
    const emitSpy = spyOn(debugEventBus, "emit").mockResolvedValue(undefined as any);
    spies.push(emitSpy);

    const ctx = new WorkflowContext({}, { id: "u1", role: "authenticated", execution_id: "exec-1" }, { debug: true });
    ctx.projectSecrets = { STRIPE_KEY: TOKEN };
    ctx.secretsLoaded = true; // si no, stepExecutor los recarga de la BD (vacía en tests) y los pisa

    let thrown: Error | null = null;
    try {
      await new GraphScheduler(throwingGraph(), ctx).run();
    } catch (error) {
      thrown = error as Error;
    }
    expect(thrown).not.toBeNull();
    expect(thrown!.message).not.toContain(TOKEN);
    expect(thrown!.message).toContain("[secret:STRIPE_KEY]");

    const failed = emitSpy.mock.calls.find(([event]) => (event as any).type === "node_failed");
    expect(failed).toBeDefined();
    const [event, opts] = failed!;
    expect(JSON.stringify(event)).not.toContain(TOKEN);
    expect((event as any).error).toContain("[secret:STRIPE_KEY]");
    expect((event as any).msg).toContain("[secret:STRIPE_KEY]");
    expect((opts as any).secrets).toEqual([{ name: "STRIPE_KEY", value: TOKEN }]);
  });

  it("orquestador: telemetry.error_message, metadata.stack, execution_failed y el error del llamante van redactados", async () => {
    const emitSpy = spyOn(debugEventBus, "emit").mockResolvedValue(undefined as any);
    const trackSpy = spyOn(telemetry, "trackExecution").mockResolvedValue(undefined as any);
    // Los secretos del proyecto se cargan de la BD dentro de stepExecutor; aquí
    // se fijan en el contexto por su punto único de lectura.
    const secretsSpy = spyOn(WorkflowContext.prototype, "secretSources").mockReturnValue([
      { name: "STRIPE_KEY", value: TOKEN },
    ]);
    spies.push(emitSpy, trackSpy, secretsSpy);

    let thrown: Error | null = null;
    try {
      await Orchestrator.getInstance().executeWorkflow(
        throwingGraph() as any,
        {},
        { id: "u1", role: "authenticated", execution_id: "exec-2" },
        "project-redact",
        "wf-redact",
        { debug: true },
      );
    } catch (error) {
      thrown = error as Error;
    }
    expect(thrown).not.toBeNull();
    expect(thrown!.message).not.toContain(TOKEN);
    expect(thrown!.stack ?? "").not.toContain(TOKEN);

    const tracked = trackSpy.mock.calls.map(([m]) => m as any).find((m) => m.status !== "success");
    expect(tracked).toBeDefined();
    expect(tracked.error_message).not.toContain(TOKEN);
    expect(tracked.error_message).toContain("[secret:STRIPE_KEY]");
    expect(String(tracked.metadata?.stack ?? "")).not.toContain(TOKEN);

    const failed = emitSpy.mock.calls.find(([event]) => (event as any).type === "execution_failed");
    expect(failed).toBeDefined();
    expect(JSON.stringify(failed![0])).not.toContain(TOKEN);
    expect((failed![1] as any).secrets).toEqual([{ name: "STRIPE_KEY", value: TOKEN }]);
  });
});
