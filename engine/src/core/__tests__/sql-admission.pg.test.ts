import { test, expect } from "bun:test";
import postgres from "postgres";
import { admitSql, SqlAdmission } from "../sql-admission";
const url = process.env.DYP421_TEST_POSTGRES_URL;
if (url && !["localhost", "127.0.0.1"].includes(new URL(url).hostname)) throw Error("Disposable loopback PostgreSQL only");
const pgTest = url ? test : test.skip;
pgTest("real driver: timed-out queued write never executes, lazy fragments, transactions, cancellation and reservation release", async () => {
 const raw = postgres(url!, {max:1,prepare:false}); const gate = new SqlAdmission(1,40,10); const sql=admitSql(raw,gate);
 const table='dyp421_'+crypto.randomUUID().replaceAll('-','');
 try {
  await sql.unsafe(`CREATE TABLE ${table}(n integer)`);
  const fragment=sql`2::int`; expect(gate.active).toBe(0);
  expect((await sql`SELECT ${fragment} AS n`)[0]!.n).toBe(2);
  expect(Array.from(await sql`SELECT 3::int`.values())).toEqual([[3]]);
  const held=sql`SELECT pg_sleep(0.15)`.execute();
  await Bun.sleep(15); expect(gate.active).toBe(1);
  await expect(Promise.resolve(sql.unsafe(`INSERT INTO ${table} VALUES (1)`))).rejects.toHaveProperty('code','DB_POOL_TIMEOUT');
  await held; await Bun.sleep(25);
  expect((await sql.unsafe(`SELECT count(*)::int AS n FROM ${table}`))[0]!.n).toBe(0);
  await sql.begin(async tx => { expect(gate.active).toBe(1); await tx.unsafe(`INSERT INTO ${table} VALUES (2)`); });
  await expect(sql.begin(async tx => { await tx.unsafe(`INSERT INTO ${table} VALUES (3)`); throw Error('rollback'); })).rejects.toThrow('rollback');
  expect((await sql.unsafe(`SELECT count(*)::int AS n FROM ${table}`))[0]!.n).toBe(1);
  const reserved=await sql.reserve(); expect(gate.active).toBe(1);
  const queued=sql`SELECT 42 AS n`; const pending=queued.then(x=>x);
  await Bun.sleep(1); await queued.cancel(); await expect(pending).rejects.toHaveProperty('code','57014');
  reserved.release(); reserved.release(); expect(gate.active).toBe(0);
  const active=sql`SELECT pg_sleep(10)`.execute(); await Bun.sleep(25); await active.cancel();
  await expect(active).rejects.toHaveProperty('code','57014'); expect(gate.active).toBe(0);
  expect((await sql`SELECT 1 AS ok`)[0]!.ok).toBe(1);
  let count=0; for await(const rows of sql`SELECT generate_series(1,3) AS n`.cursor(1))count+=rows.length;
  expect(count).toBe(3);expect(gate.active).toBe(0);
 } finally { await raw.unsafe(`DROP TABLE IF EXISTS ${table}`); await gate.close(); await raw.end(); }
},10000);

pgTest("pool LRU refuses to evict an active query and closing drains existing work", async () => {
 process.env.PROJECT_DB_MAX_POOLS='1'; process.env.PROJECT_DB_POOL_MAX='1';
 const {getProjectDb,closeProjectDb,getProjectDbStats}=await import('../project-db');
 const first=getProjectDb('dyp421-first',url!);
 try {
  const active=first`SELECT pg_sleep(0.1)`.execute(); await Bun.sleep(10);
  expect(()=>getProjectDb('dyp421-second',url!)).toThrow('All project database pools are busy');
  expect(getProjectDbStats().activeOperations).toBe(1);
  let closed=false;const closing=closeProjectDb('dyp421-first').then(()=>{closed=true;});
  await Bun.sleep(10);expect(closed).toBe(false);
  await active;await closing;expect(getProjectDbStats().activePools).toBe(0);
  const second=getProjectDb('dyp421-second',url!);expect((await second`SELECT 1 AS ok`)[0]!.ok).toBe(1);
 } finally {await closeProjectDb('dyp421-first');await closeProjectDb('dyp421-second');}
},5000);

pgTest("native cursor, COPY, notify and describe retain/release admission through completion", async () => {
 const raw=postgres(url!,{max:1,prepare:false});const gate=new SqlAdmission(1,30,10);const sql=admitSql(raw,gate);
 const table='dyp421_'+crypto.randomUUID().replaceAll('-','');
 try {
  await sql.unsafe(`CREATE TABLE ${table}(n integer)`);
  for await (const rows of sql`SELECT generate_series(1,10) AS n`.cursor(1)) {
   expect(gate.active).toBe(1);
   await expect(Promise.resolve(sql`SELECT 99`)).rejects.toHaveProperty('code','DB_POOL_TIMEOUT');
   expect(rows.length).toBe(1);break;
  }
  await Bun.sleep(10);expect(gate.active).toBe(0);
  const writable=await sql.unsafe(`COPY ${table} FROM STDIN`).writable();
  expect(gate.active).toBe(1);
  await expect(Promise.resolve(sql`SELECT 99`)).rejects.toHaveProperty('code','DB_POOL_TIMEOUT');
  writable.end('1\n2\n'); await new Promise<void>((resolve,reject)=>{writable.once('finish',resolve);writable.once('error',reject);});
  expect(gate.active).toBe(0);
  const readable=await sql.unsafe(`COPY ${table} TO STDOUT`).readable();
  let output='';for await(const chunk of readable)output+=chunk.toString();
  expect(output).toBe('1\n2\n');expect(gate.active).toBe(0);
  expect((await sql`SELECT 1 AS n`.describe()).columns[0]!.name).toBe('n');expect(gate.active).toBe(0);
  await sql.notify('dyp421_test','synthetic');expect(gate.active).toBe(0);
  await expect(Promise.resolve(sql`SELECT 1/0`)).rejects.toHaveProperty('code','22012');expect(gate.active).toBe(0);
 }finally {await raw.unsafe(`DROP TABLE IF EXISTS ${table}`);await gate.close();await raw.end();}
},5000);

pgTest("native DB HTTP returns 503 on admission timeout without a deferred write", async () => {
 const {default:router}=await import('../../routers/db');
 const {requestSqlStorage}=await import('../db');
 const {createServiceRoleToken}=await import('../security');
 const raw=postgres(url!,{max:1,prepare:false});const gate=new SqlAdmission(1,25,10);const sql=admitSql(raw,gate);
 const table='dyp421_'+crypto.randomUUID().replaceAll('-','');
 try {
  await raw.unsafe(`CREATE TABLE ${table}(n integer)`);
  const token=createServiceRoleToken();
  const held=sql`SELECT pg_sleep(0.15)`.execute();await Bun.sleep(10);
  const response=await requestSqlStorage.run(sql,()=>router.request('/sql',{
   method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},
   body:JSON.stringify({query:`INSERT INTO ${table} VALUES (42)`}),
  }));
  expect(response.status).toBe(503);expect(await response.json()).toMatchObject({code:'DB_POOL_TIMEOUT',retryable:false});
  await held;expect((await sql.unsafe(`SELECT count(*)::int n FROM ${table}`))[0]!.n).toBe(0);
 } finally {await raw.unsafe(`DROP TABLE IF EXISTS ${table}`);await gate.close();await raw.end();}
},5000);
