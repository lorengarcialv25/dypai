/**
 * Vuelta completa con cifrado REAL (DYP-380).
 *
 * `redaction-sources.test.ts` prueba el mapeo con filas a mano. Lo que un mapeo
 * a mano NO puede demostrar es la suposición de la que cuelga todo: que una fila
 * real de `system.credentials`, cifrada con Fernet como la escribe el plano de
 * control, descifra a `{ value: ... }` para un secret de proyecto y a un objeto
 * anidado para una credencial OAuth.
 *
 * No hace falta Postgres: se cifra y descifra con las funciones reales del
 * motor, y solo se sustituye la consulta, que son tres columnas NOT NULL
 * (`name`, `type`, `data_encrypted`) verificadas contra el esquema.
 */
import { describe, expect, test } from "bun:test";
import { requestConfigStorage } from "../db";
import { decryptData, encryptData } from "../encryption";
import { buildRedactionSources } from "../redaction-sources";
import { redactSecrets } from "../redact-secrets";

// Clave Fernet de juguete, generada aquí: 32 bytes en base64url. No sale de
// ningún entorno real y no descifra nada de producción.
const TEST_KEY = Buffer.alloc(32, 7).toString("base64url");

const STRIPE_KEY = "sk_live_51NxxxxxxxxxxxxxxxxTEST";
const OAUTH_TOKEN = "ya29.a0AfH6SMBxxxxxxxxxxxxxxTEST";
const REFRESH = "1//04xxxxxxxxxxxxxxxxxxxxTEST";

/** Todo lo que toca cifrado corre dentro del ALS que resuelve la clave. */
const withKey = <T>(fn: () => T): T =>
  requestConfigStorage.run({ encryption_key: TEST_KEY } as any, fn);

describe("loadRedactionSources — vuelta completa con Fernet real", () => {
  test("un secret de proyecto cifrado de verdad descifra a { value } y redacta por nombre", () => {
    const sources = withKey(() => {
      const ciphertext = encryptData({ value: STRIPE_KEY });
      expect(ciphertext).toBeTruthy();
      // Es un token Fernet real, no el valor en claro devuelto tal cual.
      expect(ciphertext).not.toContain(STRIPE_KEY);

      return buildRedactionSources([
        { name: "STRIPE_KEY", type: "custom", decrypted: decryptData(ciphertext!) },
      ]);
    });

    expect(sources).toEqual([{ name: "STRIPE_KEY", value: STRIPE_KEY }]);
  });

  test("una credencial OAuth cifrada de verdad se aplana a sus tokens", () => {
    // Es la clase exacta del incidente DYP-348: el token vive anidado dentro
    // del objeto, así que el objeto en sí no es con lo que hay que comparar.
    const sources = withKey(() => {
      const ciphertext = encryptData({
        access_token: OAUTH_TOKEN,
        refresh_token: REFRESH,
        expires_in: 3599,
        token_type: "Bearer",
      });
      return buildRedactionSources([
        { name: "google-oauth", type: "oauth2", decrypted: decryptData(ciphertext!) },
      ]);
    });

    const values = sources.map((s) => s.value);
    expect(values).toContain(OAUTH_TOKEN);
    expect(values).toContain(REFRESH);
    expect(values).not.toContain(3599);
  });

  test("lo que se archivaría no lleva ni el secret ni el token dentro", () => {
    const archived = withKey(() => {
      const sources = buildRedactionSources([
        { name: "STRIPE_KEY", type: "custom", decrypted: decryptData(encryptData({ value: STRIPE_KEY })!) },
        { name: "google-oauth", type: "oauth2", decrypted: decryptData(encryptData({ access_token: OAUTH_TOKEN })!) },
      ]);

      // Forma realista de un `response_payload`: la respuesta de un proveedor
      // que devuelve de vuelta lo que le mandamos.
      return redactSecrets(
        {
          ok: true,
          upstream: { authorization: `Bearer ${OAUTH_TOKEN}`, api_key: STRIPE_KEY },
          attempts: 1,
        },
        sources,
      );
    });

    const serialized = JSON.stringify(archived);
    expect(serialized).not.toContain(STRIPE_KEY);
    expect(serialized).not.toContain(OAUTH_TOKEN);
    expect((archived as any).attempts).toBe(1);
  });

  test("una credencial cifrada con otra clave falla explícitamente", () => {
    // Clave distinta a la que cifró: `decryptData` lanza: el cargador debe declarar incompleto el conjunto.
    const ciphertext = withKey(() => encryptData({ value: STRIPE_KEY }))!;
    const otherKey = Buffer.alloc(32, 9).toString("base64url");

    expect(() =>
      requestConfigStorage.run({ encryption_key: otherKey } as any, () => decryptData(ciphertext)),
    ).toThrow();
  });
});
