import type { CustomerListResponse, SearchCustomersParams } from './types'
import type { DypaiAction } from '../../types'

export const dypaiSearchCustomersIntegration: DypaiAction<SearchCustomersParams, CustomerListResponse> = {
  key: 'stripe_search_customers',
  label: 'Stripe: Search Customers',
  description: 'Search for customers using query syntax',
  version: '0.0.1',

  inputs: {
    apiKey: {
      type: 'string',
      required: true,
      visibility: 'user',
      description: 'Stripe secret API key (sk_...)',
    },
    query: {
      type: 'string',
      required: true,
      visibility: 'both',
      description: 'Search query (e.g., "email:\'customer@example.com\'")',
    },
    limit: {
      type: 'number',
      required: false,
      visibility: 'both',
      description: 'Number of results to return (default 10, max 100)',
    },
  },

  api: {
    url: (params) => {
      const url = new URL('https://api.stripe.com/v1/customers/search')
      url.searchParams.append('query', params.query)
      if (params.limit) url.searchParams.append('limit', params.limit.toString())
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
        customers: data.data || [],
        metadata: {
          count: (data.data || []).length,
          has_more: data.has_more || false,
        },
      },
    }
  },

  outputs: {
    customers: {
      type: 'json',
      description: 'Array of matching customer objects',
    },
    metadata: {
      type: 'json',
      description: 'Search metadata',
    },
  },
}
