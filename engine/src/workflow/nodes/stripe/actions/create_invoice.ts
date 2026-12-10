import type { CreateInvoiceParams, InvoiceResponse } from './types'
import type { DypaiAction } from '../../types'

export const dypaiCreateInvoiceIntegration: DypaiAction<CreateInvoiceParams, InvoiceResponse> = {
  key: 'stripe_create_invoice',
  label: 'Stripe: Create Invoice',
  description: 'Create a new invoice',
  version: '0.0.1',

  inputs: {
    apiKey: {
      type: 'string',
      required: true,
      visibility: 'user',
      description: 'Stripe secret API key (sk_...)',
    },
    customer: {
      type: 'string',
      required: true,
      visibility: 'both',
      description: 'Customer ID (e.g., cus_dypai_001)',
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
    collection_method: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Collection method: charge_automatically or send_invoice',
    },
  },

  api: {
    url: () => 'https://api.stripe.com/v1/invoices',
    method: 'POST',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    }),
    body: (params) => {
      const formData = new URLSearchParams()
      formData.append('customer', params.customer)

      if (params.description) formData.append('description', params.description)
      if (params.auto_advance !== undefined) {
        formData.append('auto_advance', String(params.auto_advance))
      }
      if (params.collection_method) formData.append('collection_method', params.collection_method)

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
      description: 'The created invoice object',
    },
    metadata: {
      type: 'json',
      description: 'Invoice metadata',
    },
  },
}
