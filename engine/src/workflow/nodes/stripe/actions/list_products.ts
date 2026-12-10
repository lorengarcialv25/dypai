import type { ListProductsParams, ProductListResponse } from './types'
import type { DypaiAction } from '../../types'

export const dypaiListProductsIntegration: DypaiAction<ListProductsParams, ProductListResponse> = {
  key: 'stripe_list_products',
  label: 'Stripe: List Products',
  description: 'List all products',
  version: '0.0.1',

  inputs: {
    apiKey: {
      type: 'string',
      required: true,
      visibility: 'user',
      description: 'Stripe secret API key (sk_...)',
    },
    limit: {
      type: 'number',
      required: false,
      visibility: 'both',
      description: 'Number of results to return (default 10, max 100)',
    },
    active: {
      type: 'boolean',
      required: false,
      visibility: 'both',
      description: 'Filter by active status',
    },
  },

  api: {
    url: (params) => {
      const url = new URL('https://api.stripe.com/v1/products')
      if (params.limit) url.searchParams.append('limit', params.limit.toString())
      if (params.active !== undefined) url.searchParams.append('active', String(params.active))
      return url.toString()
    },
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
        products: data.data || [],
        metadata: {
          count: (data.data || []).length,
          has_more: data.has_more || false,
        },
      },
    }
  },

  outputs: {
    products: {
      type: 'json',
      description: 'Array of product objects',
    },
    metadata: {
      type: 'json',
      description: 'List metadata',
    },
  },
}
