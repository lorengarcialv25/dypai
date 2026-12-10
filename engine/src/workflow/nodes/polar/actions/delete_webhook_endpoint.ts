import type { DypaiAction } from '../../types'

export const polarDeleteWebhookEndpoint: DypaiAction = {
  key: 'polar_delete_webhook_endpoint',
  label: 'Polar: Delete Webhook Endpoint',
  description: 'Remove a registered webhook endpoint',
  version: '0.0.1',

  inputs: {
    apiKey: { type: 'string', required: true, visibility: 'user', description: 'Polar API access token' },
    endpoint_id: { type: 'string', required: true, visibility: 'both', description: 'Webhook endpoint ID to delete' },
  },

  api: {
    url: (params) => `https://api.polar.sh/v1/webhooks/endpoints/${params.endpoint_id}`,
    method: 'DELETE',
    headers: (params) => ({ Authorization: `Bearer ${params.apiKey}` }),
  },

  mapResponse: async (response) => {
    const text = await response.text()
    const data = text ? JSON.parse(text) : {}
    return { success: true, output: { deleted: true, endpoint: data } }
  },

  outputs: {
    deleted: { type: 'boolean', description: 'Whether the endpoint was deleted' },
    endpoint: { type: 'json', description: 'Deleted endpoint object (if returned)' },
  },
}
