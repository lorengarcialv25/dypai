import type { InvoiceResponse, UpdateInvoiceParams } from './types'
import type { DypaiAction } from '../../types'

export const dypaiUpdateInvoiceIntegration: DypaiAction<UpdateInvoiceParams, InvoiceResponse> = {
  key: 'stripe_update_invoice',
  label: 'Stripe: Update Invoice',
  description: 'Update an existing invoice',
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
    description: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Invoice description',
    },
    metadata: {
      type: 'json',
      required: false,
      visibility: 'both',
      description: 'Additional metadata as key-value pairs',
    },
    auto_advance: {
      type: 'boolean',
      required: false,
      visibility: 'both',
      description: 'Auto-finalize the invoice',
    },
  },

  api: {
    url: (params) => `https://api.stripe.com/v1/invoices/${params.id}`,
    method: 'POST',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    }),
    body: (params) => {
      const formData = new URLSearchParams()

      if (params.description) formData.append('description', params.description)
      if (params.auto_advance !== undefined) {
        formData.append('auto_advance', String(params.auto_advance))
      }

      if (params.metadata) {
        Object.entries(params.metadata).forEach(([key, value]) => {
          formData.append(`metadata[${key}]`, String(value))
        })
      }

      return { body: formData.toString() }
    },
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
      description: 'The updated invoice object',
    },
    metadata: {
      type: 'json',
      description: 'Invoice metadata',
    },
  },
}
