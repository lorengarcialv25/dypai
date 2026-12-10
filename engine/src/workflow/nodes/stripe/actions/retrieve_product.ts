import type { ProductResponse, RetrieveProductParams } from './types'
import type { DypaiAction } from '../../types'

export const dypaiRetrieveProductIntegration: DypaiAction<RetrieveProductParams, ProductResponse> = {
  key: 'stripe_retrieve_product',
  label: 'Stripe: Retrieve Product',
  description: 'Retrieve an existing product by ID',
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
      description: 'Product ID (e.g., prod_1234567890)',
    },
  },

  api: {
    url: (params) => `https://api.stripe.com/v1/products/${params.id}`,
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
        product: data,
        metadata: {
          id: data.id,
          name: data.name,
          active: data.active,
        },
      },
    }
  },

  outputs: {
    product: {
      type: 'json',
      description: 'The retrieved product object',
    },
    metadata: {
      type: 'json',
      description: 'Product metadata',
    },
  },
}
