import type { ConfirmPaymentIntentParams, PaymentIntentResponse } from './types'
import type { DypaiAction } from '../../types'

export const dypaiConfirmPaymentIntentIntegration: DypaiAction<
  ConfirmPaymentIntentParams,
  PaymentIntentResponse
> = {
  key: 'stripe_confirm_payment_intent',
  label: 'Stripe: Confirm Payment Intent',
  description: 'Confirm a payment intent to complete the payment',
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
    payment_method: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Payment method ID to confirm with',
    },
  },

  api: {
    url: (params) => `https://api.stripe.com/v1/payment_intents/${params.id}/confirm`,
    method: 'POST',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    }),
    body: (params) => {
      const formData = new URLSearchParams()
      if (params.payment_method) formData.append('payment_method', params.payment_method)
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
      description: 'The confirmed payment intent object',
    },
    metadata: {
      type: 'json',
      description: 'Payment intent metadata including ID, status, amount, and currency',
    },
  },
}
