import type { DypaiAction } from '../../types'

// Full list of Polar webhook event types
const POLAR_EVENTS = [
  'checkout.created', 'checkout.updated', 'checkout.expired',
  'customer.created', 'customer.updated', 'customer.deleted', 'customer.state_changed',
  'order.created', 'order.updated', 'order.paid', 'order.refunded',
  'subscription.created', 'subscription.updated', 'subscription.active',
  'subscription.canceled', 'subscription.uncanceled', 'subscription.revoked', 'subscription.past_due',
  'refund.created', 'refund.updated',
  'product.created', 'product.updated',
  'benefit.created', 'benefit.updated',
  'benefit_grant.created', 'benefit_grant.cycled', 'benefit_grant.updated', 'benefit_grant.revoked',
  'organization.updated',
].join(', ')

export const polarCreateWebhookEndpoint: DypaiAction = {
  key: 'polar_create_webhook_endpoint',
  label: 'Polar: Create Webhook Endpoint',
  description: 'Register a new webhook endpoint to receive Polar events',
  version: '0.0.1',

  inputs: {
    apiKey: { type: 'string', required: true, visibility: 'user', description: 'Polar API access token' },
    url: { type: 'string', required: true, visibility: 'both', description: 'The URL that will receive webhook events' },
    events: { type: 'json', required: true, visibility: 'both', description: `Array of event types to subscribe to. Available: ${POLAR_EVENTS}` },
    format: { type: 'string', required: false, visibility: 'both', description: 'Payload format: "raw" (default), "discord", or "slack"', default: 'raw' },
    name: { type: 'string', required: false, visibility: 'both', description: 'Optional name to identify this endpoint' },
    organization_id: { type: 'string', required: false, visibility: 'both', description: 'Organization ID (defaults to token org)' },
  },

  api: {
    url: () => 'https://api.polar.sh/v1/webhooks/endpoints',
    method: 'POST',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/json',
    }),
    body: (params) => {
      const payload: Record<string, any> = {
        url: params.url,
        events: params.events,
        format: params.format || 'raw',
      }
      if (params.name) payload.name = params.name
      if (params.organization_id) payload.organization_id = params.organization_id
      return { body: JSON.stringify(payload) }
    },
  },

  mapResponse: async (response) => {
    const data = (await response.json()) as any
    return {
      success: true,
      output: {
        endpoint: data,
        id: data.id,
        secret: data.secret,
        url: data.url,
      },
    }
  },

  outputs: {
    endpoint: { type: 'json', description: 'Created webhook endpoint object' },
    id: { type: 'string', description: 'Endpoint ID' },
    secret: { type: 'string', description: 'Webhook signing secret — save this to validate incoming events' },
    url: { type: 'string', description: 'Endpoint URL' },
  },
}
