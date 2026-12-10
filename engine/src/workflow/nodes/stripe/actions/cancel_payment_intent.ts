import type { CancelPaymentIntentParams, PaymentIntentResponse } from './types'
import type { DypaiAction } from '../../types'

export const dypaiCancelPaymentIntentIntegration: DypaiAction<
  CancelPaymentIntentParams,
  PaymentIntentResponse
> = {
  key: 'stripe_cancel_payment_intent',
  label: 'Stripe: Cancel Payment Intent',
  description: 'Cancel a payment intent',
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
    cancellation_reason: {
      type: 'string',
      required: false,
      visibility: 'both',
      description:
        'Reason for cancellation (duplicate, fraudulent, requested_by_customer, abandoned)',
    },
  },

  api: {
    url: (params) => `https://api.stripe.com/v1/payment_intents/${params.id}/cancel`,
    method: 'POST',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    }),
    body: (params) => {
      const formData = new URLSearchParams()
      if (params.cancellation_reason) {
        formData.append('cancellation_reason', params.cancellation_reason)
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
      description: 'The canceled payment intent object',
    },
    metadata: {
      type: 'json',
      description: 'Payment intent metadata including ID, status, amount, and currency',
    },
  },
}
