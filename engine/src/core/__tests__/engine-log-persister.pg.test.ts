import { test, expect, mock } from 'bun:test';
import postgres from 'postgres';

const url = process.env.TEST_DATABASE_URL;
if (url && !['localhost', '127.0.0.1'].includes(new URL(url).hostname)) throw Error('Disposable loopback PostgreSQL only');
(url ? test : test.skip)('persister stores queryable JSONB objects, null metadata and safe codes', async () => {
  const db = postgres(url!, {max:1});
  const rollback = new Error('rollback disposable fixture');
  try {
    await db.begin(async tx => {
      // CREATE fails if this test is pointed at an existing engine_logs table.
      await tx`CREATE TABLE public.engine_logs(time timestamptz, project_id uuid, execution_id uuid, request_id text, endpoint_name text, level text, cat text, msg text, meta jsonb, environment text)`;
      mock.module('../db', () => ({metricsSql:tx}));
      mock.module('../config', () => ({getSettings:() => ({USAGE_TRACKING_ENABLED:true})}));
      const {engineLogPersister} = await import('../engineLogPersister');
      try {
        for (const meta of [{code:'DB_CONNECTION_LIMIT', cause:{code:'DB_CONNECTION_LIMIT'}}, null]) {
          engineLogPersister.enqueue({time:new Date(), project_id:'5e5e5e5e-0000-4000-8000-0000000000dc', execution_id:null, request_id:null, endpoint_name:null, level:'error', cat:'node', msg:'Safe failure', meta, environment:'draft'});
        }
        await engineLogPersister.shutdown();
        const rows = await tx`SELECT jsonb_typeof(meta) AS kind, meta->>'code' AS code, meta#>>'{cause,code}' AS cause FROM public.engine_logs ORDER BY meta NULLS LAST`;
        expect(rows).toHaveLength(2);
        expect(rows[0]).toEqual({kind:'object', code:'DB_CONNECTION_LIMIT', cause:'DB_CONNECTION_LIMIT'});
        expect(rows[1]).toEqual({kind:null, code:null, cause:null});
      } finally { await engineLogPersister.shutdown(); }
      throw rollback;
    });
  } catch(error) { if (error !== rollback) throw error; }
  finally { await db.end(); }
});
