export { opCreate } from "./create";
export { opRead } from "./read";
export { opWrite } from "./write";
export { opMerge } from "./merge";
export { opAppend } from "./append";
export { opPatchText } from "./patch-text";
export { opAttachEvidence } from "./attach-evidence";
export { opMarkPending } from "./mark-pending";
export { opListPending } from "./list-pending";
export { opProject } from "./project";
export { opFinalize, opReopen } from "./finalize";

import type { NodeExecutionContext } from "../../types";
import { opCreate } from "./create";
import { opRead } from "./read";
import { opWrite } from "./write";
import { opMerge } from "./merge";
import { opAppend } from "./append";
import { opPatchText } from "./patch-text";
import { opAttachEvidence } from "./attach-evidence";
import { opMarkPending } from "./mark-pending";
import { opListPending } from "./list-pending";
import { opProject } from "./project";
import { opFinalize, opReopen } from "./finalize";

const OPERATIONS: Record<string, (ctx: NodeExecutionContext) => Promise<any>> = {
  create: opCreate,
  read: opRead,
  write: opWrite,
  merge: opMerge,
  append: opAppend,
  patch_text: opPatchText,
  attach_evidence: opAttachEvidence,
  mark_pending: opMarkPending,
  list_pending: opListPending,
  project: opProject,
  finalize: opFinalize,
  reopen: opReopen,
};

export function getOperation(name: string) {
  return OPERATIONS[name];
}

export const OPERATION_NAMES = Object.keys(OPERATIONS);
