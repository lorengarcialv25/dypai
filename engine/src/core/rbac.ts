/**
 * JWT endpoint RBAC — shared between the HTTP router and unit tests.
 */

export type EndpointIdentity = {
  role?: string;
  app_role?: string;
};

export type JwtEndpointRoleAccessResult = {
  allowed: boolean;
  userRole: string;
  appRole?: string;
};

/**
 * Returns whether a JWT-authenticated caller may invoke an endpoint.
 * Empty `allowedRoles` means any authenticated JWT is allowed (opt-in RBAC).
 */
export function checkJwtEndpointRoleAccess(
  allowedRoles: string[] | undefined | null,
  identity: EndpointIdentity,
): JwtEndpointRoleAccessResult {
  const roles = allowedRoles || [];
  const userRole = identity.role || "authenticated";
  const appRole = identity.app_role;

  if (roles.length === 0) {
    return { allowed: true, userRole, appRole };
  }

  // Legacy: roles: ["authenticated"] means any signed-in JWT (not literal RBAC).
  if (roles.includes("authenticated")) {
    return { allowed: true, userRole, appRole };
  }

  const hasAccess =
    roles.includes(userRole)
    || (appRole ? roles.includes(appRole) : false)
    || userRole === "service_role";

  return { allowed: hasAccess, userRole, appRole };
}
