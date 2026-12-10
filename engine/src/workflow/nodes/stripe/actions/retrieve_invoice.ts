import type { InvoiceResponse, RetrieveInvoiceParams } from './types'
import type { DypaiAction } from '../../types'

export const dypaiRetrieveInvoiceIntegration: DypaiAction<RetrieveInvoiceParams, InvoiceResponse> = {
  key: 'stripe_retrieve_invoice',
  label: 'Stripe: Retrieve Invoice',
  description: 'Retrieve an existing invoice by ID',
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
      description: 'Invoice ID (e.g., inv_dypai_test)',
    },
  },

  api: {
    url: (params) => `https://api.stripe.com/v1/invoices/${params.id}`,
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
        invoice: data,
        metadata: {
          id: data.id,
          status: data.status,
          amount_due: data.amount_due,
          currency: data.currency,
        },
      },
    }
  },

  outputs: {
    invoice: {
      type: 'json',
      description: 'The retrieved invoice object',
    },
    metadata: {
      type: 'json',
      description: 'Invoice metadata',
    },
  },
}
