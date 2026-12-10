import type { ChargeResponse, UpdateChargeParams } from './types'
import type { DypaiAction } from '../../types'

export const dypaiUpdateChargeIntegration: DypaiAction<UpdateChargeParams, ChargeResponse> = {
  key: 'stripe_update_charge',
  label: 'Stripe: Update Charge',
  description: 'Update an existing charge',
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
    url: (params) => `https://api.stripe.com/v1/charges/${params.id}`,
    method: 'POST',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    }),
    body: (params) => {
      const formData = new URLSearchParams()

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
      description: 'The updated charge object',
    },
    metadata: {
      type: 'json',
      description: 'Charge metadata including ID, status, amount, currency, and paid status',
    },
  },
}
