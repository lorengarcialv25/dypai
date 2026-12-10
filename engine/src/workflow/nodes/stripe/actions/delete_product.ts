import type { DeleteProductParams, ProductDeleteResponse } from './types'
import type { DypaiAction } from '../../types'

export const dypaiDeleteProductIntegration: DypaiAction<DeleteProductParams, ProductDeleteResponse> = {
  key: 'stripe_delete_product',
  label: 'Stripe: Delete Product',
  description: 'Permanently delete a product',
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
    method: 'DELETE',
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
        deleted: data.deleted,
        id: data.id,
        metadata: {
          id: data.id,
          deleted: data.deleted,
        },
      },
    }
  },

  outputs: {
    deleted: {
      type: 'boolean',
      description: 'Whether the product was deleted',
    },
    id: {
      type: 'string',
      description: 'The ID of the deleted product',
    },
    metadata: {
      type: 'json',
      description: 'Deletion metadata',
    },
  },
}
