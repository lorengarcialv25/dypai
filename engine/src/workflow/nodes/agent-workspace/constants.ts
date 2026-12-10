/** Max size of a single value written (bytes of JSON string). */
export const MAX_VALUE_BYTES = 256 * 1024;

/** Max total size of workspace state JSON (bytes). */
export const MAX_STATE_BYTES = 1024 * 1024;

/** Max dot-path segments. */
export const MAX_PATH_SEGMENTS = 12;

export const WORKSPACES_TABLE = "system.agent_workspaces";
export const EVENTS_TABLE = "system.agent_workspace_events";
export const EVIDENCE_TABLE = "system.agent_workspace_evidence";
export const FILES_TABLE = "system.agent_workspace_files";

export const BLOCKED_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
