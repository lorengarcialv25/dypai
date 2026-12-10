import { expect, test } from "bun:test";
import postgres from "postgres";
import { randomBytes } from "node:crypto";
import { databaseInfrastructureResponse } from "../database-infrastructure-error";

// Opt in explicitly: this fixture creates and removes its own database/role.
const testUrl = process.env.DYP553_TEST_POSTGRES_URL;
test.skipIf(!testUrl)("real PostgreSQL connection limit is classified and recovers after release", async () => {
  const url = new URL(testUrl!);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new Error("DYP553_TEST_POSTGRES_URL must target an isolated local PostgreSQL");
  }
  const fixture = `dyp553_${randomBytes(6).toString("hex")}`;
  const password = "isolated-test-only";
  const admin = postgres(testUrl!, { max: 1 });
  const clients: ReturnType<typeof postgres>[] = [];
  let roleCreated = false;
  let databaseCreated = false;
  try {
    await admin.unsafe(`CREATE ROLE ${fixture} LOGIN PASSWORD '${password}'`);
    roleCreated = true;
    await admin.unsafe(`CREATE DATABASE ${fixture} OWNER ${fixture} CONNECTION LIMIT 1`);
    databaseCreated = true;
    url.username = fixture;
    url.password = password;
    url.pathname = `/${fixture}`;
    const connect = () => {
      const client = postgres(url.toString(), { max: 1, connect_timeout: 2 });
      clients.push(client);
      return client;
    };
    const occupied = connect();
    await occupied`SELECT 1`;
    const rejected = connect();
    let driverError: unknown;
    try { await rejected`SELECT 1`; } catch (error) { driverError = error; }
    expect((driverError as { code?: string })?.code).toBe("53300");
    expect(databaseInfrastructureResponse(driverError, "query", "integration-run"))
      .toMatchObject({ code: "DB_CONNECTION_LIMIT", origin: "infrastructure", retryable: false });
    await rejected.end();
    await occupied.end();
    for (let round = 0; round < 3; round++) {
      const recovered = connect();
      expect((await recovered`SELECT 1 AS ok`)[0]?.ok).toBe(1);
      await recovered.end();
    }
  } finally {
    await Promise.all(clients.map(client => client.end({ timeout: 1 })));
    if (databaseCreated) await admin.unsafe(`DROP DATABASE ${fixture} WITH (FORCE)`);
    if (roleCreated) await admin.unsafe(`DROP ROLE ${fixture}`);
    await admin.end();
  }
}, 15_000);
