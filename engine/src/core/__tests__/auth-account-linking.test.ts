import { describe, expect, test } from "bun:test";
import { ACCOUNT_LINKING } from "../auth-service";
// Better Auth's own linking decision, as the OAuth callback runs it.
// @ts-expect-error internal module without a public export
import { handleOAuthUserInfo } from "../../../node_modules/better-auth/dist/oauth2/link-account.mjs";

const OWNER = { id: "owner", email: "owner@negocio.es", emailVerified: true, role: "admin" };

async function signIn(providerId: string, emailVerified: boolean) {
  const linked: unknown[] = [];
  const context = {
    options: { account: { accountLinking: ACCOUNT_LINKING } },
    trustedProviders: ACCOUNT_LINKING.trustedProviders,
    internalAdapter: {
      findOAuthUser: async () => ({ user: OWNER, accounts: [] }),
      linkAccount: async (account: unknown) => { linked.push(account); throw new Error("stop after linking"); },
    },
  };
  const result = await handleOAuthUserInfo({ context }, {
    userInfo: { id: "attacker", email: OWNER.email, emailVerified, name: "x" },
    account: { providerId, accountId: "attacker" },
  });
  return { result, linked };
}

describe("social login linking into an existing account", () => {
  for (const provider of ["discord", "github", "microsoft", "google", "apple"]) {
    test(`${provider} with an unverified email is never linked`, async () => {
      const { result, linked } = await signIn(provider, false);
      expect(result).toEqual({ error: "account not linked", data: null });
      expect(linked).toEqual([]);
    });
  }

  test("a provider-verified email is still linked", async () => {
    const { result, linked } = await signIn("google", true);
    expect(linked).toHaveLength(1);
    expect(result).toEqual({ error: "unable to link account", data: null });
  });
});
