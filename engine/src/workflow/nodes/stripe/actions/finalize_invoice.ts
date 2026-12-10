import type { FinalizeInvoiceParams, InvoiceResponse } from './types'
import type { DypaiAction } from '../../types'

export const dypaiFinalizeInvoiceIntegration: DypaiAction<FinalizeInvoiceParams, InvoiceResponse> = {
  key: 'stripe_finalize_invoice',
  label: 'Stripe: Finalize Invoice',
  description: 'Finalize a draft invoice',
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
    auto_advance: {
      type: 'boolean',
      required: false,
      visibility: 'both',
      description: 'Auto-advance the invoice',
    },
  },

  api: {
    url: (params) => `https://api.stripe.com/v1/invoices/${params.id}/finalize`,
    method: 'POST',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    }),
    body: (params) => {
      const formData = new URLSearchParams()

      if (params.auto_advance !== undefined) {
        formData.append('auto_advance', String(params.auto_advance))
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
      description: 'The finalized invoice object',
    },
    metadata: {
      type: 'json',
      description: 'Invoice metadata',
    },
  },
}
