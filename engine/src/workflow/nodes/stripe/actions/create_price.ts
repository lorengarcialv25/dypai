import type { CreatePriceParams, PriceResponse } from './types'
import type { DypaiAction } from '../../types'

export const dypaiCreatePriceIntegration: DypaiAction<CreatePriceParams, PriceResponse> = {
  key: 'stripe_create_price',
  label: 'Stripe: Create Price',
  description: 'Create a new price for a product',
  version: '0.0.1',

  inputs: {
    apiKey: {
      type: 'string',
      required: true,
      visibility: 'user',
      description: 'Stripe secret API key (sk_...)',
    },
    product: {
      type: 'string',
      required: true,
      visibility: 'both',
      description: 'Product ID (e.g., prod_1234567890)',
    },
    currency: {
      type: 'string',
      required: true,
      visibility: 'both',
      description: 'Three-letter currency code (e.g., eur, usd)',
    },
    unit_amount: {
      type: 'number',
      required: false,
      visibility: 'both',
      description: 'Amount in cents (e.g., 1000 for $10.00)',
    },
    recurring: {
      type: 'json',
      required: false,
      visibility: 'both',
      description: 'Recurring billing configuration (interval: day/week/month/year)',
    },
    metadata: {
      type: 'json',
      required: false,
      visibility: 'both',
      description: 'Additional metadata as key-value pairs',
    },
    billing_scheme: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Billing scheme (per_unit or tiered)',
    },
  },

  api: {
    url: () => 'https://api.stripe.com/v1/prices',
    method: 'POST',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    }),
    body: (params) => {
      const formData = new URLSearchParams()

      formData.append('product', params.product)
      formData.append('currency', params.currency)

      if (params.unit_amount !== undefined)
        formData.append('unit_amount', Number(params.unit_amount).toString())
      if (params.billing_scheme) formData.append('billing_scheme', params.billing_scheme)

      if (params.recurring) {
        Object.entries(params.recurring).forEach(([key, value]) => {
          if (value) formData.append(`recurring[${key}]`, String(value))
        })
      }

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
      description: 'The created price object',
    },
    metadata: {
      type: 'json',
      description: 'Price metadata',
    },
  },
}
