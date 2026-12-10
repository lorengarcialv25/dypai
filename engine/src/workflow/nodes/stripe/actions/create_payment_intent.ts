import type { CreatePaymentIntentParams, PaymentIntentResponse } from './types'
import type { DypaiAction } from '../../types'

export const dypaiCreatePaymentIntentIntegration: DypaiAction<
  CreatePaymentIntentParams,
  PaymentIntentResponse
> = {
  key: 'stripe_create_payment_intent',
  label: 'Stripe: Create Payment Intent',
  description: 'Create a new payment intent to process a payment',
  version: '0.0.1',

  inputs: {
    apiKey: {
      type: 'string',
      required: true,
      visibility: 'user',
      description: 'Stripe secret API key (sk_...)',
    },
    amount: {
      type: 'number',
      required: true,
      visibility: 'both',
      description: 'Amount in smallest currency unit (e.g., 1000 for 10.00)',
    },
    currency: {
      type: 'string',
      required: true,
      visibility: 'both',
      description: 'Three-letter currency code (e.g., eur, usd)',
    },
    customer: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Customer ID to associate with this payment',
    },
    payment_method: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Payment method ID',
    },
    description: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Description of the payment',
    },
    receipt_email: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Email address to send receipt to',
    },
    metadata: {
      type: 'json',
      required: false,
      visibility: 'both',
      description: 'Set of key-value pairs for storing additional information',
    },
    automatic_payment_methods: {
      type: 'json',
      required: false,
      visibility: 'both',
      description: 'Enable automatic payment methods (e.g., {"enabled": true})',
    },
  },

  api: {
    url: () => 'https://api.stripe.com/v1/payment_intents',
    method: 'POST',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    }),
    body: (params) => {
      const formData = new URLSearchParams()

      formData.append('amount', Number(params.amount).toString())
      formData.append('currency', params.currency)

      if (params.customer) formData.append('customer', params.customer)
      if (params.payment_method) formData.append('payment_method', params.payment_method)
      if (params.description) formData.append('description', params.description)
      if (params.receipt_email) formData.append('receipt_email', params.receipt_email)

      if (params.metadata) {
        Object.entries(params.metadata).forEach(([key, value]) => {
          formData.append(`metadata[${key}]`, String(value))
        })
      }

      if (params.automatic_payment_methods?.enabled) {
        formData.append('automatic_payment_methods[enabled]', 'true')
      }

      return { body: formData.toString() }
    },
  },

  mapResponse: async (response) => {
    const data = (await response.json()) as any
    return {
      success: true,
      output: {
        payment_intent: data,
        metadata: {
          id: data.id,
          status: data.status,
          amount: data.amount,
          currency: data.currency,
        },
      },
    }
  },

  outputs: {
    payment_intent: {
      type: 'json',
      description: 'The created payment intent object',
    },
    metadata: {
      type: 'json',
      description: 'Payment intent metadata including ID, status, amount, and currency',
    },
  },
}
