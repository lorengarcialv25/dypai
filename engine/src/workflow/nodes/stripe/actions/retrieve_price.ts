import type { PriceResponse, RetrievePriceParams } from './types'
import type { DypaiAction } from '../../types'

export const dypaiRetrievePriceIntegration: DypaiAction<RetrievePriceParams, PriceResponse> = {
  key: 'stripe_retrieve_price',
  label: 'Stripe: Retrieve Price',
  description: 'Retrieve an existing price by ID',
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
      description: 'Price ID (e.g., price_1234567890)',
    },
  },

  api: {
    url: (params) => `https://api.stripe.com/v1/prices/${params.id}`,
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
        price: data,
        metadata: {
          id: data.id,
          product: data.product,
          unit_amount: data.unit_amount,
          currency: data.currency,
        },
      },
    }
  },

  outputs: {
    price: {
      type: 'json',
      description: 'The retrieved price object',
    },
    metadata: {
      type: 'json',
      description: 'Price metadata',
    },
  },
}
