import type { ProjectConfig } from "../core/project-config";
import type { AIBillingOrigin } from "../core/ai-billing-origin";

export type WorkerRequest =
  | {
      type: "execute";
      jobId: string;
      payload: WorkerPayload;
    }
  | {
      type: "shutdown";
    };

export type WorkerResponse =
  | {
      type: "ready";
    }
  | {
      type: "result";
      jobId: string;
      result?: any;
      error?: string;
    }
  | {
      type: "stats";
      rssMB: number;
    };

export type WorkerPayload = {
  endpointName: string;
  workflow: any;
  workflowId?: string;
  data: any;
  identity: any;
  projectId: string;
  executionId?: string;
  priority?: number; // 0 = normal, 1 = alta (pro)
  draftMode?: boolean;
  aiBillingOrigin?: AIBillingOrigin;
  executionOptions?: {
    debug?: boolean;
    stop_at_node?: string;
    /** Every database node runs in a READ ONLY transaction. */
    read_only_database?: boolean;
    /** Core passed a learned capability: only nodes within this effect may run. */
    learned_effect?: "read" | "write";
    /** The approved binding digest and operation, rechecked inside every learned database node. */
    learned_binding?: string;
    learned_endpoint_id?: string;
  };
  // Pool mode: passed from main thread to avoid Redis re-fetch in worker threads
  projectConfig?: ProjectConfig;
  projectDatabaseUrl?: string;
};
