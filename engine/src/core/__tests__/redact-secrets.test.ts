import { describe, expect, it } from "bun:test";
import {
  collectCredentialValues,
  isSensitiveKey,
  redactSecrets,
  REDACTED_KEY_PLACEHOLDER,
} from "../redact-secrets";
import { WorkflowContext } from "../../workflow/context";

const TOKEN = "sk_live_9f8e7d6c5b4a3210";

describe("redactSecrets — por valor (DYP-348)", () => {
  it("sustituye el valor del secreto donde aparezca: cabecera, URL, cuerpo", () => {
    const input = {
      headers: { "X-Custom-Auth": `Bearer ${TOKEN}` },
      url: `https://api.example.com/v1/items?key=${TOKEN}&page=2`,
      body: { note: `el token es ${TOKEN}, no lo compartas` },
    };
    const out = redactSecrets(input, [{ name: "STRIPE_KEY", value: TOKEN }]);
    expect(out.headers["X-Custom-Auth"]).toBe("Bearer [secret:STRIPE_KEY]");
    expect(out.url).toBe("https://api.example.com/v1/items?key=[secret:STRIPE_KEY]&page=2");
    expect(out.body.note).toBe("el token es [secret:STRIPE_KEY], no lo compartas");
  });

  it("no muta la entrada: los nodos siguientes ven el valor real", () => {
    const input = { headers: { "X-Custom-Auth": TOKEN } };
    redactSecrets(input, [{ name: "K", value: TOKEN }]);
    expect(input.headers["X-Custom-Auth"]).toBe(TOKEN);
  });

  it("ignora secretos demasiado cortos o que no son string", () => {
    const out = redactSecrets({ a: "valor 1234 con true" }, [
      { name: "corto", value: "1234" },
      { name: "bool", value: true },
      { name: "num", value: 123456 },
    ]);
    expect(out.a).toBe("valor 1234 con true");
  });

  it("si un secreto contiene a otro, gana el largo", () => {
    const out = redactSecrets({ a: `x ${TOKEN}-suffix y` }, [
      { name: "corto", value: TOKEN.slice(0, 10) },
      { name: "largo", value: `${TOKEN}-suffix` },
    ]);
    expect(out.a).toBe("x [secret:largo] y");
  });

  it("redacta también dentro de arrays, de Errores y de anidamientos profundos", () => {
    const out = redactSecrets(
      { list: [TOKEN, { deep: { deeper: `a${TOKEN}b` } }], err: new Error(`falló con ${TOKEN}`) },
      [{ name: "T", value: TOKEN }],
    );
    expect(out.list[0]).toBe("[secret:T]");
    expect((out.list[1] as any).deep.deeper).toBe("a[secret:T]b");
    expect((out.err as any).message).toBe("falló con [secret:T]");
  });

  it("una referencia compartida (mismo objeto bajo dos claves) se copia dos veces, no es un ciclo", () => {
    const shared = { v: TOKEN };
    const out = redactSecrets({ a: shared, b: shared }, [{ name: "T", value: TOKEN }]);
    expect(out.a).toEqual({ v: "[secret:T]" });
    expect(out.b).toEqual({ v: "[secret:T]" });
  });

  it("sobrevive a referencias circulares", () => {
    const a: any = { name: "a" };
    a.self = a;
    const out = redactSecrets(a, []);
    expect(out.name).toBe("a");
    expect(out.self).toBe("[truncated: circular]");
  });
});

describe("redactSecrets — por clave", () => {
  it("reconoce las claves con pinta de secreto y deja las que solo se parecen", () => {
    for (const key of ["Authorization", "access_token", "refresh_token", "client_secret", "X-API-Key", "apiKey", "password", "Set-Cookie", "private_key", "credentials"]) {
      expect(isSensitiveKey(key)).toBe(true);
    }
    // `token_count` SÍ es sensible por clave; lo que lo protege es que su valor
    // es numérico (ver el test siguiente). Aquí van las que ni se parecen.
    for (const key of ["tokens_used", "author", "authenticated", "user_id", "email", "public_key_id"]) {
      expect(isSensitiveKey(key)).toBe(false);
    }
  });

  it("solo redacta strings bajo esas claves: los contadores numéricos se conservan", () => {
    const out = redactSecrets({
      access_token: "eyJhbGciOi.some.jwt",
      token_count: 1234,
      usage: { tokens: 88 },
      nested: { Authorization: "Basic abc" },
    });
    expect(out.access_token).toBe(REDACTED_KEY_PLACEHOLDER);
    expect(out.token_count).toBe(1234);
    expect(out.usage.tokens).toBe(88);
    expect(out.nested.Authorization).toBe(REDACTED_KEY_PLACEHOLDER);
  });
});

describe("collectCredentialValues", () => {
  it("aplana los strings de una credencial resuelta, sin los cortos", () => {
    const values = collectCredentialValues({
      access_token: TOKEN,
      nested: { refresh_token: "rt_1234567890" },
      expires_in: 3600,
      flag: "yes",
    });
    expect(values.has(TOKEN)).toBe(true);
    expect(values.has("rt_1234567890")).toBe(true);
    expect(values.has("yes")).toBe(false);
  });
});

describe("WorkflowContext.getExecutionSnapshot redacta (lo que sirve trace_mode: full)", () => {
  it("oculta secretos del proyecto y credenciales resueltas en inputs, results y variables", () => {
    const context = new WorkflowContext({ q: "hola" }, { id: "u1", role: "authenticated" });
    context.projectSecrets = { OPENAI_KEY: TOKEN };
    context.trackCredentialValues({ access_token: "ya29.credential-value-1234" });

    context.addStepInput("http_1", { headers: { "X-Custom": `Bearer ${TOKEN}` }, url: "https://x" });
    context.addStepResult("http_1", { body: { access_token: "ya29.credential-value-1234", echoed: `k=${TOKEN}` } }, "resp");

    const snapshot = context.getExecutionSnapshot();
    expect(snapshot.nodes_inputs.http_1.headers["X-Custom"]).toBe("Bearer [secret:OPENAI_KEY]");
    expect(snapshot.nodes_results.http_1.body.access_token).toBe(REDACTED_KEY_PLACEHOLDER);
    expect(snapshot.nodes_results.http_1.body.echoed).toBe("k=[secret:OPENAI_KEY]");
    expect(snapshot.variables.resp.body.echoed).toBe("k=[secret:OPENAI_KEY]");

    // El contexto vivo sigue intacto: el siguiente nodo lee el valor real.
    expect(context.nodesResults.http_1.body.echoed).toBe(`k=${TOKEN}`);
    expect(context.nodesResults.http_1.body.access_token).toBe("ya29.credential-value-1234");
  });

  it("una credencial resuelta se redacta por valor aunque aparezca bajo una clave inocente", () => {
    const context = new WorkflowContext({}, { id: "u1" });
    context.trackCredentialValues({ token: "ya29.credential-value-1234" });
    context.addStepResult("n", { debug_echo: "got ya29.credential-value-1234 back" });
    expect(context.getExecutionSnapshot().nodes_results.n.debug_echo).toBe("got [secret:credential] back");
  });
});
