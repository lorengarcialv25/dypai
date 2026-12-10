import type { DypaiAction } from '../../types'

export const polarListWebhookEndpoints: DypaiAction = {
  key: 'polar_list_webhook_endpoints',
  label: 'Polar: List Webhook Endpoints',
  description: 'List all registered webhook endpoints in your Polar organization',
  version: '0.0.1',

  inputs: {
    apiKey: { type: 'string', required: true, visibility: 'user', description: 'Polar API access token' },
    organization_id: { type: 'string', required: false, visibility: 'both', description: 'Filter by organization ID' },
    limit: { type: 'number', required: false, visibility: 'both', description: 'Number of results (max 100)', default: 10 },
    page: { type: 'number', required: false, visibility: 'both', description: 'Page number', default: 1 },
  },

  api: {
    url: (params) => {
      const qs = new URLSearchParams()
      if (params.organization_id) qs.set('organization_id', params.organization_id)
      if (params.limit) qs.set('limit', String(params.limit))
      if (params.page) qs.set('page', String(params.page))
      return `https://api.polar.sh/v1/webhooks/endpoints?${qs.toString()}`
    },
    method: 'GET',
    headers: (params) => ({ Authorization: `Bearer ${params.apiKey}` }),
  },

  mapResponse: async (response) => {
    const data = (await response.json()) as any
    return { success: true, output: { items: data.items ?? [], pagination: data.pagination } }
  },

  outputs: {
    items: { type: 'json', description: 'Array of webhook endpoints' },
    pagination: { type: 'json', description: 'Pagination metadata' },
  },
}
