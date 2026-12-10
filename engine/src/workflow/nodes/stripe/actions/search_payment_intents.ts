import type { PaymentIntentListResponse, SearchPaymentIntentsParams } from './types'
import type { DypaiAction } from '../../types'

export const dypaiSearchPaymentIntentsIntegration: DypaiAction<
  SearchPaymentIntentsParams,
  PaymentIntentListResponse
> = {
  key: 'stripe_search_payment_intents',
  label: 'Stripe: Search Payment Intents',
  description: 'Search for payment intents using query syntax',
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
      description: "Search query (e.g., \"status:'succeeded' AND currency:'usd'\")",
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
      const url = new URL('https://api.stripe.com/v1/payment_intents/search')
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
        payment_intents: data.data || [],
        metadata: {
          count: (data.data || []).length,
          has_more: data.has_more || false,
        },
      },
    }
  },

  outputs: {
    payment_intents: {
      type: 'json',
      description: 'Array of matching payment intent objects',
    },
    metadata: {
      type: 'json',
      description: 'Search metadata including count and has_more',
    },
  },
}
