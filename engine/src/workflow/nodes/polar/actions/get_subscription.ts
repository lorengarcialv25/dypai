import type { DypaiAction } from '../../types'

export const polarGetSubscription: DypaiAction = {
  key: 'polar_get_subscription',
  label: 'Polar: Get Subscription',
  description: 'Retrieve a subscription by ID',
  version: '0.0.1',

  inputs: {
    apiKey: { type: 'string', required: true, visibility: 'user', description: 'Polar API access token' },
    subscription_id: { type: 'string', required: true, visibility: 'both', description: 'Subscription ID' },
  },

  api: {
    url: (params) => `https://api.polar.sh/v1/subscriptions/${params.subscription_id}`,
    method: 'GET',
    headers: (params) => ({ Authorization: `Bearer ${params.apiKey}` }),
  },

  mapResponse: async (response) => {
    const data = (await response.json()) as any
    return { success: true, output: { subscription: data } }
  },

  outputs: {
    subscription: { type: 'json', description: 'Subscription object' },
  },
}
