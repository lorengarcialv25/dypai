import { sql, requestSqlStorage } from "./db";

export class ScheduleMutationBusyError extends Error {
  constructor() { super("Schedule definitions are being modified; retry sync"); }
}

/**
 * Project DB only. SQL writers (including API and endpoint CASCADE deletes)
 * automatically participate, unlike an advisory Redis lease. Ordinary reads
 * remain available. NOWAIT avoids deadlocks with publishers; callers retry.
 * Never keep these locks while executing a workflow.
 */
export async function withScheduleMutation<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await sql.begin(async (tx) => {
      await tx`SET LOCAL lock_timeout = '2s'`;
      await tx`SET LOCAL statement_timeout = '5s'`;
      await tx`SET LOCAL idle_in_transaction_session_timeout = '10s'`;
      await tx`LOCK TABLE system.endpoints, system.schedules IN SHARE ROW EXCLUSIVE MODE NOWAIT`;
      return requestSqlStorage.run(tx as unknown as typeof sql, run);
    }) as T;
  } catch (error: any) {
    if (error?.code === "55P03") throw new ScheduleMutationBusyError();
    throw error;
  }
}
