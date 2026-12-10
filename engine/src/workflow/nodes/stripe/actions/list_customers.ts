import type { CustomerListResponse, ListCustomersParams } from './types'
import type { DypaiAction } from '../../types'

export const dypaiListCustomersIntegration: DypaiAction<ListCustomersParams, CustomerListResponse> = {
  key: 'stripe_list_customers',
  label: 'Stripe: List Customers',
  description: 'List all customers',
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
    email: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Filter by email address',
    },
    created: {
      type: 'json',
      required: false,
      visibility: 'both',
      description: 'Filter by creation date',
    },
  },

  api: {
    url: (params) => {
      const url = new URL('https://api.stripe.com/v1/customers')
      if (params.limit) url.searchParams.append('limit', params.limit.toString())
      if (params.email) url.searchParams.append('email', params.email)
      if (params.created) {
        Object.entries(params.created).forEach(([key, value]) => {
          url.searchParams.append(`created[${key}]`, String(value))
        })
      }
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
      description: 'Array of customer objects',
    },
    metadata: {
      type: 'json',
      description: 'List metadata',
    },
  },
}
