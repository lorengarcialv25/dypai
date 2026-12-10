import type { ListPaymentIntentsParams, PaymentIntentListResponse } from './types'
import type { DypaiAction } from '../../types'

export const dypaiListPaymentIntentsIntegration: DypaiAction<
  ListPaymentIntentsParams,
  PaymentIntentListResponse
> = {
  key: 'stripe_list_payment_intents',
  label: 'Stripe: List Payment Intents',
  description: 'List all payment intents',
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
    created: {
      type: 'json',
      required: false,
      visibility: 'both',
      description: 'Filter by creation date (e.g., {"gt": 1633024800})',
    },
  },

  api: {
    url: (params) => {
      const url = new URL('https://api.stripe.com/v1/payment_intents')
      if (params.limit) url.searchParams.append('limit', params.limit.toString())
      if (params.customer) url.searchParams.append('customer', params.customer)
      if (params.created) {
        Object.entries(params.created).forEach(([key, value]) => {
          url.searchParams.append(`created[${key}]`, String(value))
        })
      }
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
      description: 'Array of payment intent objects',
    },
    metadata: {
      type: 'json',
      description: 'List metadata including count and has_more',
    },
  },
}
