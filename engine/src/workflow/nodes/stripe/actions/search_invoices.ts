import type { InvoiceListResponse, SearchInvoicesParams } from './types'
import type { DypaiAction } from '../../types'

export const dypaiSearchInvoicesIntegration: DypaiAction<SearchInvoicesParams, InvoiceListResponse> = {
  key: 'stripe_search_invoices',
  label: 'Stripe: Search Invoices',
  description: 'Search for invoices using query syntax',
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
      description: 'Search query (e.g., "customer:\'cus_dypai_001\'")',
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
      const url = new URL('https://api.stripe.com/v1/invoices/search')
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
        invoices: data.data || [],
        metadata: {
          count: (data.data || []).length,
          has_more: data.has_more || false,
        },
      },
    }
  },

  outputs: {
    invoices: {
      type: 'json',
      description: 'Array of matching invoice objects',
    },
    metadata: {
      type: 'json',
      description: 'Search metadata',
    },
  },
}
