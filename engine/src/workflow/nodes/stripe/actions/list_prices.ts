import type { ListPricesParams, PriceListResponse } from './types'
import type { DypaiAction } from '../../types'

export const dypaiListPricesIntegration: DypaiAction<ListPricesParams, PriceListResponse> = {
  key: 'stripe_list_prices',
  label: 'Stripe: List Prices',
  description: 'List all prices',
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
    product: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Filter by product ID',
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
      const url = new URL('https://api.stripe.com/v1/prices')
      if (params.limit) url.searchParams.append('limit', params.limit.toString())
      if (params.product) url.searchParams.append('product', params.product)
      if (params.active !== undefined) url.searchParams.append('active', params.active.toString())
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
        prices: data.data || [],
        metadata: {
          count: (data.data || []).length,
          has_more: data.has_more || false,
        },
      },
    }
  },

  outputs: {
    prices: {
      type: 'json',
      description: 'Array of price objects',
    },
    metadata: {
      type: 'json',
      description: 'List metadata',
    },
  },
}
