import type { ListSubscriptionsParams, SubscriptionListResponse } from './types'
import type { DypaiAction } from '../../types'

export const dypaiListSubscriptionsIntegration: DypaiAction<
  ListSubscriptionsParams,
  SubscriptionListResponse
> = {
  key: 'stripe_list_subscriptions',
  label: 'Stripe: List Subscriptions',
  description: 'List all subscriptions',
  version: '0.0.1',

  inputs: {
    apiKey: {
      type: 'string',
      required: true,
      visibility: 'user',
      description: 'Stripe secret API key (sk_...)',
    },
    limit: {
      type: 'number',
      required: false,
      visibility: 'both',
      description: 'Number of results to return (default 10, max 100)',
    },
    customer: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Filter by customer ID',
    },
    status: {
      type: 'string',
      required: false,
      visibility: 'both',
      description:
        'Filter by status (active, past_due, unpaid, canceled, incomplete, incomplete_expired, trialing, all)',
    },
    price: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Filter by price ID',
    },
  },

  api: {
    url: (params) => {
      const url = new URL('https://api.stripe.com/v1/subscriptions')
      if (params.limit) url.searchParams.append('limit', params.limit.toString())
      if (params.customer) url.searchParams.append('customer', params.customer)
      if (params.status) url.searchParams.append('status', params.status)
      if (params.price) url.searchParams.append('price', params.price)
      return url.toString()
    },
    method: 'GET',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    }),
  },

  mapResponse: async (response) => {
    const data = (await response.json()) as any
    return {
      success: true,
      output: {
        subscriptions: data.data || [],
        metadata: {
          count: (data.data || []).length,
          has_more: data.has_more || false,
        },
      },
    }
  },

  outputs: {
    subscriptions: {
      type: 'json',
      description: 'Array of subscription objects',
    },
    metadata: {
      type: 'json',
      description: 'List metadata',
    },
  },
}
