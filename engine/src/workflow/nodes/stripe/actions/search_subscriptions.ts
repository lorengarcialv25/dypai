import type { SearchSubscriptionsParams, SubscriptionListResponse } from './types'
import type { DypaiAction } from '../../types'

export const dypaiSearchSubscriptionsIntegration: DypaiAction<
  SearchSubscriptionsParams,
  SubscriptionListResponse
> = {
  key: 'stripe_search_subscriptions',
  label: 'Stripe: Search Subscriptions',
  description: 'Search for subscriptions using query syntax',
  version: '0.0.1',

  inputs: {
    apiKey: {
      type: 'string',
      required: true,
      visibility: 'user',
      description: 'Stripe secret API key (sk_...)',
    },
    query: {
      type: 'string',
      required: true,
      visibility: 'both',
      description: "Search query (e.g., \"status:'active' AND customer:'cus_xxx'\")",
    },
    limit: {
      type: 'number',
      required: false,
      visibility: 'both',
      description: 'Number of results to return (default 10, max 100)',
    },
  },

  api: {
    url: (params) => {
      const url = new URL('https://api.stripe.com/v1/subscriptions/search')
      url.searchParams.append('query', params.query)
      if (params.limit) url.searchParams.append('limit', params.limit.toString())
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
      description: 'Array of matching subscription objects',
    },
    metadata: {
      type: 'json',
      description: 'Search metadata',
    },
  },
}
