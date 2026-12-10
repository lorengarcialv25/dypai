import type { ChargeResponse, CreateChargeParams } from './types'
import type { DypaiAction } from '../../types'

export const dypaiCreateChargeIntegration: DypaiAction<CreateChargeParams, ChargeResponse> = {
  key: 'stripe_create_charge',
  label: 'Stripe: Create Charge',
  description: 'Create a new charge to process a payment',
  version: '0.0.1',

  inputs: {
    apiKey: {
      type: 'string',
      required: true,
      visibility: 'user',
      description: 'Stripe secret API key (sk_...)',
    },
    amount: {
      type: 'number',
      required: true,
      visibility: 'both',
      description: 'Amount in smallest currency unit (e.g., 1000 for 10.00)',
    },
    currency: {
      type: 'string',
      required: true,
      visibility: 'both',
      description: 'Three-letter currency code (e.g., eur, usd)',
    },
    customer: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Customer ID to associate with this charge',
    },
    source: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Payment source ID (e.g., card token or saved card ID)',
    },
    description: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Description of the charge',
    },
    metadata: {
      type: 'json',
      required: false,
      visibility: 'both',
      description: 'Set of key-value pairs for storing additional information',
    },
    capture: {
      type: 'boolean',
      required: false,
      visibility: 'both',
      description: 'Whether to immediately capture the charge (defaults to true)',
    },
  },

  api: {
    url: () => 'https://api.stripe.com/v1/charges',
    method: 'POST',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    }),
    body: (params) => {
      const formData = new URLSearchParams()
      formData.append('amount', Number(params.amount).toString())
      formData.append('currency', params.currency)

      if (params.customer) formData.append('customer', params.customer)
      if (params.source) formData.append('source', params.source)
      if (params.description) formData.append('description', params.description)
      if (params.capture !== undefined) formData.append('capture', String(params.capture))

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
      description: 'The created charge object',
    },
    metadata: {
      type: 'json',
      description: 'Charge metadata including ID, status, amount, currency, and paid status',
    },
  },
}
