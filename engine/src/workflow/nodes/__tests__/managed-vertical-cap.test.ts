import { describe, expect, it } from "bun:test";
import { enforceVerticalRuntimeMonthlyCap, type ManagedAIPolicy } from "../ai/managed";

/** Solo los campos que el gate lee; el resto no participa. */
function policyFor(verticalSlug: string | null): ManagedAIPolicy {
  return {
    organizationId: "11111111-1111-1111-1111-111111111111",
    verticalSlug,
    draftMode: false,
  } as ManagedAIPolicy;
}

describe("enforceVerticalRuntimeMonthlyCap", () => {
  it("con el tope a 0 (default) no consulta uso ni lanza", async () => {
    let consultas = 0;
    await enforceVerticalRuntimeMonthlyCap(policyFor("dytrain"), {
      capUsd: 0,
      mode: "exempt",
      getUsage: async () => { consultas += 1; return 999; },
    });
    expect(consultas).toBe(0);
  });

  it("un proyecto sin vertical no se ve afectado", async () => {
    let consultas = 0;
    await enforceVerticalRuntimeMonthlyCap(policyFor(null), {
      capUsd: 10,
      mode: "exempt",
      getUsage: async () => { consultas += 1; return 999; },
    });
    expect(consultas).toBe(0);
  });

  it('en modo "charge" (paga el monedero) el tope no aplica', async () => {
    let consultas = 0;
    await enforceVerticalRuntimeMonthlyCap(policyFor("dytrain"), {
      capUsd: 10,
      mode: "charge",
      getUsage: async () => { consultas += 1; return 999; },
    });
    expect(consultas).toBe(0);
  });

  it("vertical exento por debajo del tope pasa", async () => {
    await enforceVerticalRuntimeMonthlyCap(policyFor("dytrain"), {
      capUsd: 10,
      mode: "exempt",
      getUsage: async () => 9.99,
    });
  });

  it("vertical exento en el tope o por encima corta con el mensaje de seguridad", async () => {
    await expect(
      enforceVerticalRuntimeMonthlyCap(policyFor("dytrain"), {
        capUsd: 10,
        mode: "exempt",
        getUsage: async () => 10,
      }),
    ).rejects.toThrow("Límite mensual de seguridad de IA alcanzado para esta aplicación.");
  });

  it("si el contador no puede leer (fail-open devuelve 0), la llamada pasa", async () => {
    await enforceVerticalRuntimeMonthlyCap(policyFor("dytrain"), {
      capUsd: 10,
      mode: "exempt",
      getUsage: async () => 0,
    });
  });
});
