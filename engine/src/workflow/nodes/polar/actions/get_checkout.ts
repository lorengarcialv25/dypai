import type { DypaiAction } from '../../types'

export const polarGetCheckout: DypaiAction = {
  key: 'polar_get_checkout',
  label: 'Polar: Get Checkout',
  description: 'Retrieve a checkout session by ID',
  version: '0.0.1',

  inputs: {
    apiKey: { type: 'string', required: true, visibility: 'user', description: 'Polar API access token' },
    checkout_id: { type: 'string', required: true, visibility: 'both', description: 'Checkout session ID' },
  },

  api: {
    url: (params) => `https://api.polar.sh/v1/checkouts/${params.checkout_id}`,
    method: 'GET',
    headers: (params) => ({ Authorization: `Bearer ${params.apiKey}` }),
  },

  mapResponse: async (response) => {
    const data = (await response.json()) as any
    return {
      success: true,
      output: {
        checkout: data,
        status: data.status,
        url: data.url,
      },
    }
  },

  outputs: {
    checkout: { type: 'json', description: 'Checkout session object' },
    status: { type: 'string', description: 'Checkout status (open, confirmed, succeeded, failed)' },
    url: { type: 'string', description: 'Checkout URL' },
  },
}
