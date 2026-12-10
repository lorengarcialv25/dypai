/**
 * Isolated compiler child process.
 *
 * This is a fault-containment boundary, not a security boundary. Kubernetes
 * still supplies the filesystem, identity and egress restrictions for
 * untrusted user code.
 */
import {
  errorMessage,
  type CompileFlowProcessRequest,
  type CompileFlowProcessResponse,
} from "./flowCompileCore";
import { runFlowCompilePipeline } from "./flowCompilePipeline";

let compiling = false;
let shutdownRequested = false;

function send(message: CompileFlowProcessResponse): void {
  if (typeof process.send !== "function") {
    throw new Error("Compiler child process started without an IPC channel.");
  }
  process.send(message);
}

async function compile(message: Extract<CompileFlowProcessRequest, { type: "compile" }>): Promise<void> {
  if (compiling || shutdownRequested) return;
  compiling = true;
  const req = message.request;

  try {
    const result = await runFlowCompilePipeline(req, {
      adapt: req.adapt,
      capabilityCatalog: req.catalog ?? undefined,
      timeoutMs: req.timeoutMs,
      onPhase: (phase) => send({ type: "phase", id: req.id, phase }),
    });
    // JSON string, not the object: the IR contains ref builder methods that are
    // deliberately removed by the compiler's JSON serialization boundary.
    send({ type: "phase", id: req.id, phase: "serialization" });
    send({ type: "result", id: req.id, resultJson: JSON.stringify(result) });
  } catch (error) {
    send({
      type: "result",
      id: req.id,
      resultJson: JSON.stringify({
        ok: false,
        diagnostics: [{
          severity: "error",
          rule: "flow_compile_failed",
          message: errorMessage(error),
          file: req.diagFile,
        }],
      }),
    });
  } finally {
    compiling = false;
    if (shutdownRequested) process.exit(0);
  }
}

if (typeof process.send !== "function") {
  console.error("Compiler child process requires Bun IPC.");
  process.exit(1);
}

process.on("message", (raw: unknown) => {
  if (!raw || typeof raw !== "object") return;
  const message = raw as CompileFlowProcessRequest;

  if (message.type === "shutdown") {
    shutdownRequested = true;
    if (!compiling) process.exit(0);
    return;
  }
  if (message.type === "compile") {
    void compile(message);
  }
});

process.on("disconnect", () => {
  // The supervisor disappeared; do not leave an orphan compiler behind.
  process.exit(0);
});

send({ type: "ready" });
