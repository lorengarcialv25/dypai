import type { PaymentIntentResponse, UpdatePaymentIntentParams } from './types'
import type { DypaiAction } from '../../types'

export const dypaiUpdatePaymentIntentIntegration: DypaiAction<
  UpdatePaymentIntentParams,
  PaymentIntentResponse
> = {
  key: 'stripe_update_payment_intent',
  label: 'Stripe: Update Payment Intent',
  description: 'Update an existing payment intent',
  version: '0.0.1',

  inputs: {
    apiKey: {
      type: 'string',
      required: true,
      visibility: 'user',
      description: 'Stripe secret API key (sk_...)',
    },
    id: {
      type: 'string',
      required: true,
      visibility: 'both',
      description: 'Payment Intent ID (e.g., pi_dypai_999)',
    },
    amount: {
      type: 'number',
      required: false,
      visibility: 'both',
      description: 'Updated amount in cents',
    },
    currency: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Three-letter ISO currency code',
    },
    customer: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Customer ID',
    },
    description: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Updated description',
    },
    metadata: {
      type: 'json',
      required: false,
      visibility: 'both',
      description: 'Updated metadata',
    },
  },

  api: {
    url: (params) => `https://api.stripe.com/v1/payment_intents/${params.id}`,
    method: 'POST',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    }),
    body: (params) => {
      const formData = new URLSearchParams()

      if (params.amount) formData.append('amount', Number(params.amount).toString())
      if (params.currency) formData.append('currency', params.currency)
      if (params.customer) formData.append('customer', params.customer)
      if (params.description) formData.append('description', params.description)

      if (params.metadata) {
        Object.entries(params.metadata).forEach(([key, value]) => {
          formData.append(`metadata[${key}]`, String(value))
        })
      }

      return { body: formData.toString() }
    },
  },

  mapResponse: async (response) => {
    const data = (await response.json()) as any
    return {
      success: true,
      output: {
        payment_intent: data,
        metadata: {
          id: data.id,
          status: data.status,
          amount: data.amount,
          currency: data.currency,
        },
      },
    }
  },

  outputs: {
    payment_intent: {
      type: 'json',
      description: 'The updated payment intent object',
    },
    metadata: {
      type: 'json',
      description: 'Payment intent metadata including ID, status, amount, and currency',
    },
  },
}
