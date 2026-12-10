import type { CapturePaymentIntentParams, PaymentIntentResponse } from './types'
import type { DypaiAction } from '../../types'

export const dypaiCapturePaymentIntentIntegration: DypaiAction<
  CapturePaymentIntentParams,
  PaymentIntentResponse
> = {
  key: 'stripe_capture_payment_intent',
  label: 'Stripe: Capture Payment Intent',
  description: 'Capture an authorized payment intent',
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
    amount_to_capture: {
      type: 'number',
      required: false,
      visibility: 'both',
      description: 'Amount to capture in cents (defaults to full amount)',
    },
  },

  api: {
    url: (params) => `https://api.stripe.com/v1/payment_intents/${params.id}/capture`,
    method: 'POST',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    }),
    body: (params) => {
      const formData = new URLSearchParams()
      if (params.amount_to_capture) {
        formData.append('amount_to_capture', Number(params.amount_to_capture).toString())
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
      description: 'The captured payment intent object',
    },
    metadata: {
      type: 'json',
      description: 'Payment intent metadata including ID, status, amount, and currency',
    },
  },
}
