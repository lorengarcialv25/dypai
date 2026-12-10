import type { InvoiceResponse, PayInvoiceParams } from './types'
import type { DypaiAction } from '../../types'

export const dypaiPayInvoiceIntegration: DypaiAction<PayInvoiceParams, InvoiceResponse> = {
  key: 'stripe_pay_invoice',
  label: 'Stripe: Pay Invoice',
  description: 'Pay an invoice',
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
    paid_out_of_band: {
      type: 'boolean',
      required: false,
      visibility: 'both',
      description: 'Mark invoice as paid out of band',
    },
  },

  api: {
    url: (params) => `https://api.stripe.com/v1/invoices/${params.id}/pay`,
    method: 'POST',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    }),
    body: (params) => {
      const formData = new URLSearchParams()
      if (params.paid_out_of_band !== undefined) {
        formData.append('paid_out_of_band', String(params.paid_out_of_band))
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
      description: 'The paid invoice object',
    },
    metadata: {
      type: 'json',
      description: 'Invoice metadata',
    },
  },
}
