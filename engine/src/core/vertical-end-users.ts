import { sql } from "./db";
import type { ProjectConfig } from "./project-config";

const DYTRAINER_SLUGS = new Set(["dytrain", "dytrainer"]);

export type VerticalEndUserSource = "dytrainer_active_clients" | "auth_users";

export function verticalEndUserCapEnforced(): boolean {
  return ["1", "true", "yes", "on"].includes(
    String(process.env.VERTICAL_ENDUSER_CAP_ENFORCE || "").trim().toLowerCase(),
  );
}

export function verticalEndUserSource(verticalSlug: string | null | undefined): VerticalEndUserSource {
  const normalized = String(verticalSlug || "").trim().toLowerCase();
  return DYTRAINER_SLUGS.has(normalized) ? "dytrainer_active_clients" : "auth_users";
}

/**
 * Count the business entity billed by each vertical.
 *
 * Dytrainer plans are sold by active client records, not by login accounts:
 * coaches/admins must not consume client seats, a client does not need a login
 * to consume one, and archived/deleted clients release their seat.
 *
 * Unknown verticals retain the historical auth-user fallback until they
 * register their own domain counter.
 */
export async function countVerticalEndUsers(
  verticalSlug: string | null | undefined,
): Promise<number> {
  const source = verticalEndUserSource(verticalSlug);
  const [row] = source === "dytrainer_active_clients"
    ? await sql`
        SELECT COUNT(*)::int AS n
        FROM public.clients_data
        WHERE archived_at IS NULL
          AND deleted_at IS NULL
      `
    : await sql`SELECT COUNT(*)::int AS n FROM auth."user"`;

  return Number(row?.n ?? 0);
}

export function effectiveVerticalEndUserLimit(
  config: Pick<
    ProjectConfig,
    "billing_state" | "end_users_limit" | "trial_end_users_limit" | "vertical_slug"
  >,
): number | null {
  if (String(config.billing_state || "").trim().toLowerCase() === "trialing") {
    if (config.trial_end_users_limit != null) {
      return Number(config.trial_end_users_limit);
    }
    // Safe rollout fallback for a trial project whose control-plane migration
    // has not populated the new field yet. Never collapse an existing trial
    // from 100 to its 15-seat entry tier during a mixed-version deployment.
    if (verticalEndUserSource(config.vertical_slug) === "dytrainer_active_clients") {
      return 100;
    }
  }
  return config.end_users_limit != null ? Number(config.end_users_limit) : null;
}

export async function isActiveDytrainerClient(userId: string): Promise<boolean> {
  const [row] = await sql`
    SELECT EXISTS (
      SELECT 1
      FROM public.clients_data
      WHERE user_id = ${userId}
        AND archived_at IS NULL
        AND deleted_at IS NULL
    ) AS active
  `;
  return row?.active === true;
}

export function isClientCapacityMutation(
  verticalSlug: string | null | undefined,
  endpointName: string,
  input: Record<string, unknown>,
): boolean {
  if (verticalEndUserSource(verticalSlug) !== "dytrainer_active_clients") return false;
  if (endpointName === "create-client") return true;
  if (endpointName === "archive-client") {
    const value = input.archivado;
    return value === false || value === "false" || value === 0 || value === "0";
  }
  if (endpointName === "restore-item") {
    return String(input.tipo || "").trim().toLowerCase() === "cliente";
  }
  return false;
}
