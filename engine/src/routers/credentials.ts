import { Hono } from "hono";
import { sql } from "../core/db";
import { requireServiceRole } from "../core/security";

type Variables = {
  user: any;
}

const credentials = new Hono<{ Variables: Variables }>();

credentials.use("*", async (c, next) => {
  try {
    const authHeader = c.req.header("Authorization");
    c.set("user", requireServiceRole(authHeader));
    await next();
  } catch (error: any) {
    return c.json({ error: error.message }, 403);
  }
});

import { CREDENTIAL_REGISTRY } from "../workflow/nodes/credentials";

credentials.get("/types", async (c) => {
  // Retornar las definiciones estáticas de los nodos
  return c.json(CREDENTIAL_REGISTRY);
});

credentials.get("/", async (c) => {
  const type = c.req.query("type");
  try {
    let result;
    if (type) {
      // type='custom' son secretos de proyecto (resueltos por nombre), NO credenciales:
      // nunca se exponen por este endpoint ni aparecen en el picker de credenciales.
      result = await sql`
        SELECT id, name, type, created_at, updated_at
        FROM system.credentials
        WHERE type = ${type} AND type <> 'custom'
        ORDER BY created_at DESC
      `;
    } else {
      result = await sql`
        SELECT id, name, type, created_at, updated_at
        FROM system.credentials
        WHERE type <> 'custom'
        ORDER BY created_at DESC
      `;
    }
    return c.json(result);
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

// SECURITY: El endpoint POST de creación de credenciales fue eliminado.
// Las credenciales SOLO se crean a través de la API Python (Control Plane),
// que encripta los datos con Fernet antes de almacenarlos en system.credentials.
// Esto evita que se puedan crear credenciales sin encriptar.

credentials.delete("/:id", async (c) => {
  const id = c.req.param("id");
  try {
    await sql`DELETE FROM system.credentials WHERE id = ${id}`;
    return c.json({ status: "success" });
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

export default credentials;
