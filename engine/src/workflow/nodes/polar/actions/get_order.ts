import type { DypaiAction } from '../../types'

export const polarGetOrder: DypaiAction = {
  key: 'polar_get_order',
  label: 'Polar: Get Order',
  description: 'Retrieve a specific order by ID',
  version: '0.0.1',

  inputs: {
    apiKey: { type: 'string', required: true, visibility: 'user', description: 'Polar API access token' },
    order_id: { type: 'string', required: true, visibility: 'both', description: 'Order ID' },
  },

  api: {
    url: (params) => `https://api.polar.sh/v1/orders/${params.order_id}`,
    method: 'GET',
    headers: (params) => ({ Authorization: `Bearer ${params.apiKey}` }),
  },

  mapResponse: async (response) => {
    const data = (await response.json()) as any
    return { success: true, output: { order: data } }
  },

  outputs: {
    order: { type: 'json', description: 'Order object' },
  },
}
