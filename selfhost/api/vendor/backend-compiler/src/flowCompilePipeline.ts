/**
 * Shared compile pipeline for in-process and isolated-child paths.
 *
 * Autocontained flows: compile `rawSource` directly.
 * Shared-module flows: Bun.build the *captured* closure (immutable bytes),
 * then compile the bundled ESM. Runs inside the killable child process under one
 * timeout when sandbox is ON.
 */
import {
  compileFlowSource,
  type CompileFlowRequest,
  type CompileFlowResult,
  type CompileFlowSourceOptions,
} from "./flowCompileCore";
import { bundleCapturedClosure } from "./flowSharedModules";
import { join } from "node:path";

export async function runFlowCompilePipeline(
  req: Pick<
    CompileFlowRequest,
    | "rawSource"
    | "diagFile"
    | "importBust"
    | "needsBundle"
    | "entryRelPath"
    | "entrySource"
    | "dependencies"
    | "taskTempRoot"
  >,
  options: CompileFlowSourceOptions = {},
): Promise<CompileFlowResult> {
  let compileSource = req.rawSource;

  if (req.needsBundle) {
    options.onPhase?.("bundle");
    const entryRelPath = req.entryRelPath ?? req.diagFile;
    const entrySource = req.entrySource ?? req.rawSource;
    const bundled = await bundleCapturedClosure({
      entryRelPath,
      entrySource,
      dependencies: req.dependencies ?? [],
      diagFile: req.diagFile,
      materializeRoot: req.taskTempRoot
        ? join(req.taskTempRoot, "closure")
        : undefined,
    });
    if (!bundled.ok || !bundled.bundledSource) {
      return { ok: false, diagnostics: bundled.diagnostics };
    }
    compileSource = bundled.bundledSource;
  }

  return compileFlowSource(compileSource, req.diagFile, req.importBust, {
    ...options,
    tempDir: req.taskTempRoot
      ? join(req.taskTempRoot, "import")
      : options.tempDir,
  });
}
