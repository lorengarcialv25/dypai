import type { DypaiAction } from '../../types'

export const polarCreateProduct: DypaiAction = {
  key: 'polar_create_product',
  label: 'Polar: Create Product',
  description: 'Create a new product. For subscriptions set recurring_interval to "month" or "year". For one-time purchases leave it empty.',
  version: '0.0.1',

  inputs: {
    apiKey: { type: 'string', required: true, visibility: 'user', description: 'Polar API access token' },
    name: { type: 'string', required: true, visibility: 'both', description: 'Product name (3–64 chars)' },
    prices: { type: 'json', required: true, visibility: 'both', description: 'Array of price objects. Fixed price example: [{"amount_type": "fixed", "price_amount": 999, "price_currency": "usd"}]' },
    description: { type: 'string', required: false, visibility: 'both', description: 'Product description (markdown supported)' },
    recurring_interval: { type: 'string', required: false, visibility: 'both', description: 'Billing interval for subscriptions: "month" or "year". Leave empty for one-time purchases.' },
    organization_id: { type: 'string', required: false, visibility: 'both', description: 'Organization ID (defaults to token org)' },
  },

  api: {
    url: () => 'https://api.polar.sh/v1/products/',
    method: 'POST',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/json',
    }),
    body: (params) => {
      const payload: Record<string, any> = {
        name: params.name,
        prices: params.prices,
      }
      if (params.description) payload.description = params.description
      if (params.recurring_interval) payload.recurring_interval = params.recurring_interval
      if (params.organization_id) payload.organization_id = params.organization_id
      return { body: JSON.stringify(payload) }
    },
  },

  mapResponse: async (response) => {
    const data = (await response.json()) as any
    return { success: true, output: { product: data } }
  },

  outputs: {
    product: { type: 'json', description: 'Created product object' },
  },
}
