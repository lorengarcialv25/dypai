import type { DeleteInvoiceParams, InvoiceDeleteResponse } from './types'
import type { DypaiAction } from '../../types'

export const dypaiDeleteInvoiceIntegration: DypaiAction<DeleteInvoiceParams, InvoiceDeleteResponse> = {
  key: 'stripe_delete_invoice',
  label: 'Stripe: Delete Invoice',
  description: 'Permanently delete a draft invoice',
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
      description: 'Whether the invoice was deleted',
    },
    id: {
      type: 'string',
      description: 'The ID of the deleted invoice',
    },
    metadata: {
      type: 'json',
      description: 'Deletion metadata',
    },
  },
}
