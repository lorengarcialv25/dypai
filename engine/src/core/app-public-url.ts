/**
 * Default public origin of an app from its frontend slug, used by auth links
 * when the project has neither `auth_redirect_url` nor a custom domain.
 *
 * Platform default: https://{slug}.dypai.app. A self-hosted box serves apps on
 * its own domain, so it sets APP_PUBLIC_URL_TEMPLATE (e.g.
 * `https://{slug}.example.com`). Unset → the platform default, unchanged.
 */
const PLATFORM_TEMPLATE = "https://{slug}.dypai.app";

export function appOriginFromSlug(slug: string, env: NodeJS.ProcessEnv = process.env): string {
  const template = (env.APP_PUBLIC_URL_TEMPLATE || "").trim() || PLATFORM_TEMPLATE;
  return template.replace(/\{slug\}/g, slug).replace(/\/+$/, "");
}
