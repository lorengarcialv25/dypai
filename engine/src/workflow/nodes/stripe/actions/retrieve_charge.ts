import type { ChargeResponse, RetrieveChargeParams } from './types'
import type { DypaiAction } from '../../types'

export const dypaiRetrieveChargeIntegration: DypaiAction<RetrieveChargeParams, ChargeResponse> = {
  key: 'stripe_retrieve_charge',
  label: 'Stripe: Retrieve Charge',
  description: 'Retrieve an existing charge by ID',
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
  },

  api: {
    url: (params) => `https://api.stripe.com/v1/charges/${params.id}`,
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
      description: 'The retrieved charge object',
    },
    metadata: {
      type: 'json',
      description: 'Charge metadata including ID, status, amount, currency, and paid status',
    },
  },
}
