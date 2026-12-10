import type { CaptureChargeParams, ChargeResponse } from './types'
import type { DypaiAction } from '../../types'

export const dypaiCaptureChargeIntegration: DypaiAction<CaptureChargeParams, ChargeResponse> = {
  key: 'stripe_capture_charge',
  label: 'Stripe: Capture Charge',
  description: 'Capture a previously authorized charge',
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
      description: 'Charge ID (e.g., ch_1234567890)',
    },
    amount: {
      type: 'number',
      required: false,
      visibility: 'both',
      description: 'Amount to capture in cents (defaults to full amount)',
    },
  },

  api: {
    url: (params) => `https://api.stripe.com/v1/charges/${params.id}/capture`,
    method: 'POST',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    }),
    body: (params) => {
      const formData = new URLSearchParams()
      if (params.amount) {
        formData.append('amount', Number(params.amount).toString())
      }
      return { body: formData.toString() }
    },
  },

  mapResponse: async (response) => {
    const data = (await response.json()) as any
    return {
      success: true,
      output: {
        charge: data,
        metadata: {
          id: data.id,
          status: data.status,
          amount: data.amount,
          currency: data.currency,
          paid: data.paid,
        },
      },
    }
  },

  outputs: {
    charge: {
      type: 'json',
      description: 'The captured charge object',
    },
    metadata: {
      type: 'json',
      description: 'Charge metadata including ID, status, amount, currency, and paid status',
    },
  },
}
