import type { InvoiceListResponse, ListInvoicesParams } from './types'
import type { DypaiAction } from '../../types'

export const dypaiListInvoicesIntegration: DypaiAction<ListInvoicesParams, InvoiceListResponse> = {
  key: 'stripe_list_invoices',
  label: 'Stripe: List Invoices',
  description: 'List all invoices',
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
    customer: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Filter by customer ID',
    },
    status: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Filter by invoice status',
    },
  },

  api: {
    url: (params) => {
      const url = new URL('https://api.stripe.com/v1/invoices')
      if (params.limit) url.searchParams.append('limit', params.limit.toString())
      if (params.customer) url.searchParams.append('customer', params.customer)
      if (params.status) url.searchParams.append('status', params.status)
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
      description: 'Array of invoice objects',
    },
    metadata: {
      type: 'json',
      description: 'List metadata',
    },
  },
}
