import type { DypaiAction } from '../../types'

export const polarRevokeSubscription: DypaiAction = {
  key: 'polar_revoke_subscription',
  label: 'Polar: Revoke Subscription',
  description: 'Cancel / revoke an active subscription immediately',
  version: '0.0.1',

  inputs: {
    apiKey: { type: 'string', required: true, visibility: 'user', description: 'Polar API access token' },
    subscription_id: { type: 'string', required: true, visibility: 'both', description: 'Subscription ID to revoke' },
  },

  api: {
    url: (params) => `https://api.polar.sh/v1/subscriptions/${params.subscription_id}`,
    method: 'DELETE',
    headers: (params) => ({ Authorization: `Bearer ${params.apiKey}` }),
  },

  mapResponse: async (response) => {
    const data = (await response.json()) as any
    return { success: true, output: { subscription: data } }
  },

  outputs: {
    subscription: { type: 'json', description: 'Revoked subscription object' },
  },
}
