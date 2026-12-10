import type { DypaiAction } from '../../types'

export const polarListOrders: DypaiAction = {
  key: 'polar_list_orders',
  label: 'Polar: List Orders',
  description: 'List one-time purchase orders',
  version: '0.0.1',

  inputs: {
    apiKey: { type: 'string', required: true, visibility: 'user', description: 'Polar API access token' },
    organization_id: { type: 'string', required: false, visibility: 'both', description: 'Filter by organization ID' },
    product_id: { type: 'string', required: false, visibility: 'both', description: 'Filter by product ID' },
    customer_id: { type: 'string', required: false, visibility: 'both', description: 'Filter by customer ID' },
    limit: { type: 'number', required: false, visibility: 'both', description: 'Number of results (max 100)', default: 10 },
    page: { type: 'number', required: false, visibility: 'both', description: 'Page number', default: 1 },
  },

  api: {
    url: (params) => {
      const qs = new URLSearchParams()
      if (params.organization_id) qs.set('organization_id', params.organization_id)
      if (params.product_id) qs.set('product_id', params.product_id)
      if (params.customer_id) qs.set('customer_id', params.customer_id)
      if (params.limit) qs.set('limit', String(params.limit))
      if (params.page) qs.set('page', String(params.page))
      return `https://api.polar.sh/v1/orders?${qs.toString()}`
    },
    method: 'GET',
    headers: (params) => ({ Authorization: `Bearer ${params.apiKey}` }),
  },

  mapResponse: async (response) => {
    const data = (await response.json()) as any
    return { success: true, output: { items: data.items ?? [], pagination: data.pagination } }
  },

  outputs: {
    items: { type: 'json', description: 'Array of orders' },
    pagination: { type: 'json', description: 'Pagination metadata' },
  },
}
