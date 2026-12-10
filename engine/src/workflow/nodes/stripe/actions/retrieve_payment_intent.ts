import type { PaymentIntentResponse, RetrievePaymentIntentParams } from './types'
import type { DypaiAction } from '../../types'

export const dypaiRetrievePaymentIntentIntegration: DypaiAction<
  RetrievePaymentIntentParams,
  PaymentIntentResponse
> = {
  key: 'stripe_retrieve_payment_intent',
  label: 'Stripe: Retrieve Payment Intent',
  description: 'Retrieve an existing payment intent by ID',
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
  },

  api: {
    url: (params) => `https://api.stripe.com/v1/payment_intents/${params.id}`,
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
      description: 'The retrieved payment intent object',
    },
    metadata: {
      type: 'json',
      description: 'Payment intent metadata including ID, status, amount, and currency',
    },
  },
}
