import type { DypaiAction } from '../../types'

export const polarListProducts: DypaiAction = {
  key: 'polar_list_products',
  label: 'Polar: List Products',
  description: 'List all products in your Polar organization',
  version: '0.0.1',

  inputs: {
    apiKey: { type: 'string', required: true, visibility: 'user', description: 'Polar API access token' },
    organization_id: { type: 'string', required: false, visibility: 'both', description: 'Filter by organization ID' },
    query: { type: 'string', required: false, visibility: 'both', description: 'Search by product name' },
    is_archived: { type: 'boolean', required: false, visibility: 'both', description: 'Filter archived products' },
    is_recurring: { type: 'boolean', required: false, visibility: 'both', description: 'Filter subscription products (true) or one-time (false)' },
    limit: { type: 'number', required: false, visibility: 'both', description: 'Number of results (max 100)', default: 10 },
    page: { type: 'number', required: false, visibility: 'both', description: 'Page number', default: 1 },
  },

  api: {
    url: (params) => {
      const qs = new URLSearchParams()
      if (params.organization_id) qs.set('organization_id', params.organization_id)
      if (params.query) qs.set('query', params.query)
      if (params.is_archived !== undefined && params.is_archived !== null) qs.set('is_archived', String(params.is_archived))
      if (params.is_recurring !== undefined && params.is_recurring !== null) qs.set('is_recurring', String(params.is_recurring))
      if (params.limit) qs.set('limit', String(params.limit))
      if (params.page) qs.set('page', String(params.page))
      return `https://api.polar.sh/v1/products/?${qs.toString()}`
    },
    method: 'GET',
    headers: (params) => ({ Authorization: `Bearer ${params.apiKey}` }),
  },

  mapResponse: async (response) => {
    const data = (await response.json()) as any
    return { success: true, output: { items: data.items ?? [], pagination: data.pagination } }
  },

  outputs: {
    items: { type: 'json', description: 'Array of products' },
    pagination: { type: 'json', description: 'Pagination metadata' },
  },
}
