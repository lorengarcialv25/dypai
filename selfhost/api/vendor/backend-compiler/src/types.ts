export type BackendDiagnostic = {
  severity: "error" | "warn";
  rule: string;
  endpoint?: string;
  file?: string;
  loc?: string;
  message: string;
  fix_hint?: string;
  details?: import("./flowCompileCore").FlowCompileDiagnostic["details"];
};

export type SnapshotFile = {
  path: string;
  content: string;
};

export type SnapshotInput = {
  files: SnapshotFile[];
};
