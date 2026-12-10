import { describe, expect, test } from "bun:test";
import { databaseInfrastructureResponse, databaseInfrastructureCause } from "../database-infrastructure-error";

describe("database infrastructure diagnostics", () => {
  for (const driver of [
    {code:"53300", message:'too many connections for database "private-db"'},
    {code:"08P01", message:'server login has been failing, cached error: too many connections for database "private-db" ('},
  ]) test(`classifies ${driver.code} without exposing database details`, () => {
    const response = databaseInfrastructureResponse({...driver, query:"SELECT private", detail:"password=secret"}, "query", "invocation-a")!;
    expect(response).toMatchObject({code:"DB_CONNECTION_LIMIT", origin:"infrastructure", helper:"db", operation:"query", invocation_id:"invocation-a", retryable:false});
    expect(JSON.stringify(response)).not.toContain("private");
    expect(JSON.stringify(response)).not.toContain("secret");
  });
  test("distinguishes unavailable connections and pool acquisition timeouts", () => {
    expect(databaseInfrastructureResponse({code:"CONNECT_TIMEOUT"}, "insert", "invocation-a")).toMatchObject({code:"DB_CONNECTION_UNAVAILABLE",retryable:false});
    expect(databaseInfrastructureResponse({code:"DB_POOL_TIMEOUT"}, "query", "invocation-a")).toMatchObject({code:"DB_POOL_TIMEOUT",retryable:false});
  });
  test("does not guess infrastructure from an arbitrary exception or invalid SQL", () => {
    for (const error of [{code:"42601",message:"syntax error"},{code:"08P01",message:"unsupported startup parameter"},new Error("too many connections for database foo"),{code:"P0001",message:"too many connections for database foo"}])
      expect(databaseInfrastructureResponse(error,"query","invocation-a")).toBeUndefined();
    expect(databaseInfrastructureResponse({code:"53300"},"unknown","invocation-a")).toBeUndefined();
  });
  test("copies only bounded known diagnostic fields", () => {
    const result=databaseInfrastructureCause({code:"DB_POOL_TIMEOUT",origin:"infrastructure",helper:"db",operation:"query",invocation_id:"x".repeat(129),query:"private"});
    expect(result).toEqual({code:"DB_POOL_TIMEOUT",origin:"infrastructure",helper:"db",operation:"query"});
    expect(databaseInfrastructureCause({code:"DB_POOL_TIMEOUT",origin:"user",helper:"db",operation:"query"})).toBeUndefined();
  });
});
