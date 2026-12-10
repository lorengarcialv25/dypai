import { isVerticalAIProject, verticalAIOptions, verticalAIRequest, VerticalAIRuntimeError } from "../core/vertical-ai-runtime";
/**
 * Platform status — el canal plataforma→coach de las apps verticales.
 *
 * Lo consume el platform widget central (assets.dypai.app/platform/widget.js)
 * que la plantilla carga SOLO para el rol coach/admin: countdown del trial,
 * paywall al expirar, avisos de tope de usuarios. El widget vive en nuestro
 * CDN (actualizable para todas las apps a la vez); este endpoint es su única
 * fuente de datos.
 *
 * Auth: JWT de la app (el mismo Bearer de los endpoints autenticados) y
 * ADEMÁS rol coach/admin en la auth."user" del proyecto — los clientes
 * finales del coach reciben 403 y jamás ven nada de billing.
 *
 * Solo existe para proyectos con vertical_slug (404 en el resto): las apps
 * de Studio normales gestionan su plan en el dashboard de DYPAI.
 */

import { Hono } from "hono";
import { sql } from "../core/db";
import { validateToken } from "../core/security";
import { getProject } from "../middleware/project";
import { logger } from "../core/logger";
import { getSettings } from "../core/config";
import {
  countVerticalEndUsers,
  effectiveVerticalEndUserLimit,
} from "../core/vertical-end-users";
import { checkScopedRateLimit } from "../middleware/pool-gate";
import { parseVerticalReportInput } from "../core/vertical-report";

const platform = new Hono();

const COACH_ROLES = new Set(["coach", "admin"]);

type VerticalHelp = {
  tutorial_id: string;
  whatsapp_url: string;
};

/**
 * Acciones de ayuda que consume el widget central.
 *
 * Viven en plataforma, no en la plantilla, para que podamos cambiar el
 * tutorial o el canal de soporte de todas las apps instaladas sin volver a
 * compilar cada proyecto. Los dos slugs de Dytrainer se mantienen mientras
 * termina la normalización histórica dytrain → dytrainer.
 */
const DYTRAINER_HELP: VerticalHelp = {
  tutorial_id: "dytrainer-owner-v1",
  whatsapp_url:
    "https://wa.me/00000000000?text=Hola%2C%20necesito%20ayuda%20con%20mi%20app%20de%20Dytrainer",
};

const VERTICAL_HELP: Record<string, VerticalHelp> = {
  dytrain: DYTRAINER_HELP,
  dytrainer: DYTRAINER_HELP,
};

platform.get("/status", async (c) => {
  const { config } = getProject(c);

  if (!config.vertical_slug) {
    return c.json({ error: "Not found" }, 404);
  }

  const authHeader = c.req.header("Authorization");
  if (!authHeader) return c.json({ error: "Authentication required" }, 401);

  let userId: string;
  try {
    const payload = await validateToken(authHeader);
    userId = payload.sub;
  } catch {
    return c.json({ error: "Invalid token" }, 401);
  }

  try {
    // Rol en LA APP (auth del proyecto), no en el JWT: el token de better-auth
    // dice "authenticated"; quién es coach lo sabe la tabla de usuarios.
    const [me] = await sql`
      SELECT role, email FROM auth."user" WHERE id = ${userId} LIMIT 1
    `;
    if (!me || !COACH_ROLES.has(String(me.role || ""))) {
      return c.json({ error: "Forbidden" }, 403);
    }

    // Medidores de uso GENÉRICOS: el widget pinta lo que llegue aquí, sin
    // saber de "clientes" — cada vertical enseña lo suyo (clientes, citas,
    // GB…). Dytrainer mide fichas activas de clients_data: una ficha consume
    // plaza aunque aún no tenga login; admins/coaches y archivados no cuentan.
    const usage: Array<{ key: string; used: number; limit: number }> = [];
    const effectiveLimit = effectiveVerticalEndUserLimit(config);
    if (effectiveLimit != null) {
      const count = await countVerticalEndUsers(config.vertical_slug);
      usage.push({ key: "clients", used: count, limit: effectiveLimit });
    }

    let aiUsage: unknown = undefined;
    if (isVerticalAIProject() && me.email) {
      try {
        aiUsage = (await verticalAIRequest<{ai_usage: unknown}>(verticalAIOptions(), '/owner/status', {app_user_email: me.email})).ai_usage;
      } catch (error) {
        // Invited coaches/admins do not inherit the organization's financial
        // permissions. Do not disclose whether their employer has a bag.
        if (!(error instanceof VerticalAIRuntimeError && error.code === 'forbidden')) {
          aiUsage = {state: 'unavailable', as_of: null, actions: {history: false, topup: null}};
        }
      }
    }
    c.header('Cache-Control', 'private, no-store');
    return c.json({
      ai_usage: aiUsage,
      vertical_slug: config.vertical_slug,
      billing_state: config.billing_state,
      trial_ends_at: config.trial_ends_at,
      plan_tier: config.plan_tier,
      plan_end_users_limit: config.end_users_limit,
      trial_end_users_limit: config.trial_end_users_limit,
      effective_end_users_limit: effectiveLimit,
      // Alta con tarjeta (jul-12): con sub enlazada el trial se activa SOLO
      // al día 7 (Polar cobra) — el widget no debe pedir "activar", solo
      // ofrecer gestionar/cancelar. Sin sub = trial clásico → CTA de activar.
      has_subscription: Boolean(config.billing_subscription_id),
      usage,
      // Mi cuenta de la vertical: ahí viven suscripción/checkout/facturas.
      upgrade_url: `https://dypai.ai/es/${config.vertical_slug}/cuenta`,
      // La puerta de la "graduación": editar la app en DYPAI Studio. El
      // widget la enseña como "Personalizar mi app" (revelación al aterrizar).
      studio_url: config.organization_id
        ? `https://dypai.ai/${config.organization_id}/projects/${config.project_id}/studio`
        : null,
      // Soporte server-driven: el widget sigue siendo genérico y cada
      // vertical decide qué ayuda ofrece sin hornearla en las apps.
      help: VERTICAL_HELP[String(config.vertical_slug).toLowerCase()] ?? null,
    });
  } catch (err) {
    logger.error("platform/status failed", { error: String(err) });
    return c.json({ error: "Internal error" }, 500);
  }
});

// Proxy only the explicit owner operations. Identity always comes from the
// verified app session and is checked again against the org owner by the API.
for (const operation of ['history', 'checkout', 'order-status'] as const) {
  platform.post(`/ai/${operation}`, async c => {
    const {config} = getProject(c);
    if (!config.vertical_slug || !isVerticalAIProject()) return c.json({error:'Not found'},404);
    let userId: string;
    try {userId=(await validateToken(c.req.header('Authorization') || '')).sub;}
    catch {return c.json({error:'Authentication required'},401);}
    const [me] = await sql`SELECT role,email FROM auth."user" WHERE id=${userId} LIMIT 1`;
    if (!me?.email || !COACH_ROLES.has(String(me.role || ''))) return c.json({error:'Forbidden'},403);
    const body=await c.req.json().catch(()=>({}));
    const payload=operation==='history' ? {days:body.days,timezone:body.timezone}
      : operation==='checkout' ? {offer_id:body.offer_id,action_key:body.action_key} : {order_id:body.order_id};
    try {
      const result=await verticalAIRequest(verticalAIOptions(), `/owner/${operation}`, {...payload,app_user_email:me.email});
      c.header('Cache-Control','private, no-store');return c.json(result as any);
    } catch(error) {
      if(error instanceof VerticalAIRuntimeError && error.code==='forbidden')return c.json({error:'Forbidden'},403);
      return c.json({error:'AI usage temporarily unavailable'},503);
    }
  });
}

/**
 * SSO app→plataforma: acuña un magic link de un salto para que el coach
 * aterrice DENTRO de DYPAI ya autenticado (Mi cuenta o Studio) — sin
 * pantalla de login. El engine llama a la api autenticado con la api key
 * del PROYECTO (server-side; jamás toca el navegador); la api verifica que
 * el email del admin de la app mapea a un owner/admin de la org dueña y
 * emite un token de 5 min que consume la página /auth/magic de la web.
 */
platform.post("/handoff", async (c) => {
  const { config } = getProject(c);

  if (!config.vertical_slug) {
    return c.json({ error: "Not found" }, 404);
  }

  const authHeader = c.req.header("Authorization");
  if (!authHeader) return c.json({ error: "Authentication required" }, 401);

  let userId: string;
  try {
    const payload = await validateToken(authHeader);
    userId = payload.sub;
  } catch {
    return c.json({ error: "Invalid token" }, 401);
  }

  try {
    const [me] = await sql`
      SELECT role, email FROM auth."user" WHERE id = ${userId} LIMIT 1
    `;
    if (!me || !COACH_ROLES.has(String(me.role || ""))) {
      return c.json({ error: "Forbidden" }, 403);
    }
    if (!me.email) return c.json({ error: "No email on account" }, 400);
    if (!config.project_api_key) return c.json({ error: "Handoff unavailable" }, 503);

    const body = await c.req.json().catch(() => ({}));
    const target = body?.target === "studio" ? "studio" : "account";

    const apiBase = getSettings().PLATFORM_API_URL.replace(/\/+$/, "");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    let res: Response;
    try {
      res = await fetch(`${apiBase}/auth/vertical-handoff`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": config.project_api_key,
        },
        body: JSON.stringify({ app_user_email: me.email, target }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      // 404 = el email no mapea a un dueño de la org → el widget cae al
      // link normal (login con la contraseña única). No es un fallo.
      logger.info("platform/handoff not minted", { status: res.status });
      return c.json({ error: "Handoff not available" }, 404);
    }
    const data = (await res.json()) as { handoff_url?: string };
    if (!data?.handoff_url) return c.json({ error: "Handoff not available" }, 404);
    return c.json({ url: data.handoff_url });
  } catch (err) {
    logger.error("platform/handoff failed", { error: String(err) });
    return c.json({ error: "Internal error" }, 500);
  }
});

/**
 * Incidencias desde la burbuja. La identidad sale del JWT y de auth."user";
 * el navegador solo aporta categoría, texto y la ruta visible.
 */
platform.post("/report", async (c) => {
  const { config, projectId } = getProject(c);

  if (!config.vertical_slug) {
    return c.json({ error: "Not found" }, 404);
  }

  const authHeader = c.req.header("Authorization");
  if (!authHeader) return c.json({ error: "Authentication required" }, 401);

  let userId: string;
  try {
    const payload = await validateToken(authHeader);
    userId = payload.sub;
  } catch {
    return c.json({ error: "Invalid token" }, 401);
  }

  try {
    const [me] = await sql`
      SELECT role, email, name
      FROM auth."user"
      WHERE id = ${userId}
      LIMIT 1
    `;
    if (!me || !COACH_ROLES.has(String(me.role || ""))) {
      return c.json({ error: "Forbidden" }, 403);
    }
    if (!me.email) return c.json({ error: "No email on account" }, 400);
    if (!config.project_api_key) {
      return c.json({ error: "Support channel unavailable" }, 503);
    }

    const parsed = parseVerticalReportInput(await c.req.json().catch(() => null));
    if (!parsed.ok) {
      return c.json({ error: parsed.code }, 422);
    }

    // Primera barrera, distribuida entre los pods del Engine. La API aplica
    // además un límite de proyecto respaldado por Postgres.
    const rate = await checkScopedRateLimit(
      "vertical-support-report",
      `${projectId}:${userId}`,
      5,
      10 * 60 * 1000,
    );
    if (!rate.allowed) {
      c.header("Retry-After", String(rate.retryAfterSeconds));
      return c.json(
        {
          error: rate.unavailable
            ? "Support channel temporarily unavailable"
            : "Too many reports",
          retry_after: rate.retryAfterSeconds,
        },
        rate.unavailable ? 503 : 429,
      );
    }

    const apiBase = getSettings().PLATFORM_API_URL.replace(/\/+$/, "");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    let res: Response;
    try {
      try {
        res = await fetch(`${apiBase}/contact/vertical`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": config.project_api_key,
          },
          body: JSON.stringify({
            name: String(me.name || me.email),
            email: String(me.email),
            kind: parsed.value.kind,
            message: parsed.value.message,
            url: parsed.value.url,
            locale: parsed.value.locale,
            user_agent: String(c.req.header("user-agent") || "").slice(0, 500) || null,
          }),
          signal: controller.signal,
        });
      } catch (error) {
        logger.warn("platform/report control plane unavailable", {
          error: error instanceof Error ? error.name : "unknown",
        });
        return c.json({ error: "Support channel unavailable" }, 503);
      }
    } finally {
      clearTimeout(timer);
    }

    if (res.status === 429) {
      c.header("Retry-After", res.headers.get("Retry-After") || "600");
      return c.json({ error: "Too many reports" }, 429);
    }
    if (!res.ok) {
      logger.error("platform/report delivery failed", { status: res.status });
      return c.json({ error: "Support channel unavailable" }, 503);
    }
    return c.json({ ok: true }, 201);
  } catch (err) {
    logger.error("platform/report failed", { error: String(err) });
    return c.json({ error: "Internal error" }, 500);
  }
});

export default platform;
