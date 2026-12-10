/**
 * Shared Google OAuth / Service Account token helpers for Google API nodes.
 */

export async function getGoogleAccessToken(
  credentials: Record<string, any>,
  scopes: string[]
): Promise<string> {
  if (credentials.auth_type === "oauth2" || credentials.access_token) {
    if (!credentials.access_token) {
      throw new Error(
        "OAuth2 access token is required. Please reconnect your Google account."
      );
    }
    return credentials.access_token;
  }

  const saJson =
    typeof credentials.service_account_json === "string"
      ? JSON.parse(credentials.service_account_json)
      : credentials.service_account_json;

  if (!saJson?.client_email || !saJson?.private_key) {
    throw new Error(
      "Service account JSON must contain client_email and private_key."
    );
  }

  const now = Math.floor(Date.now() / 1000);
  const header = btoa(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = btoa(
    JSON.stringify({
      iss: saJson.client_email,
      scope: scopes.join(" "),
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    })
  );

  const pemContent = saJson.private_key
    .replace("-----BEGIN PRIVATE KEY-----", "")
    .replace("-----END PRIVATE KEY-----", "")
    .replace(/\s/g, "");

  const binaryKey = Uint8Array.from(atob(pemContent), (c) => c.charCodeAt(0));
  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    binaryKey,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signInput = new TextEncoder().encode(`${header}.${payload}`);
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    signInput
  );
  const sig = btoa(String.fromCharCode(...new Uint8Array(signature)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  const jwt = `${header}.${payload}.${sig}`;

  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`,
  });

  const tokenData = (await tokenResponse.json()) as any;
  if (!tokenResponse.ok) {
    throw new Error(
      `Google auth error: ${tokenData.error_description || tokenData.error}`
    );
  }
  return tokenData.access_token;
}

export function googleApiErrorMessage(
  service: string,
  status: number,
  data: any
): string {
  const msg =
    data?.error?.message ||
    data?.error_description ||
    (typeof data?.error === "string" ? data.error : null) ||
    JSON.stringify(data);

  if (status === 401) {
    return `${service} API error (401): ${msg}. Please reconnect your Google account.`;
  }
  if (status === 403) {
    return `${service} API error (403): ${msg}. Check that the required Google API is enabled and your OAuth scopes cover this operation.`;
  }
  return `${service} API error (${status}): ${msg}`;
}
