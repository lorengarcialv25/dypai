import type { DypaiAction } from '../../types'

export const dypaiCreateCheckoutSessionIntegration: DypaiAction = {
  key: 'stripe_create_checkout_session',
  label: 'Stripe: Create Checkout Session',
  description: 'Create a Stripe Checkout Session for one-time payments or subscriptions',
  version: '0.0.1',

  inputs: {
    apiKey: {
      type: 'string',
      required: true,
      visibility: 'user',
      description: 'Stripe secret API key (sk_...)',
    },
    mode: {
      type: 'string',
      required: true,
      visibility: 'both',
      description: 'Checkout mode: payment (one-time) or subscription (recurring)',
      default: 'subscription',
    },
    price_id: {
      type: 'string',
      required: true,
      visibility: 'both',
      description: 'Stripe Price ID (price_...)',
    },
    quantity: {
      type: 'number',
      required: false,
      visibility: 'both',
      description: 'Quantity (default 1)',
      default: 1,
    },
    success_url: {
      type: 'string',
      required: true,
      visibility: 'both',
      description: 'URL to redirect after successful payment',
    },
    cancel_url: {
      type: 'string',
      required: true,
      visibility: 'both',
      description: 'URL to redirect if customer cancels',
    },
    client_reference_id: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Your internal reference ID (e.g., user ID)',
    },
    customer: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Existing Stripe customer ID, resolved for the authenticated buyer on the server. Mutually exclusive with customer_email.',
    },
    customer_email: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Pre-fill customer email on checkout page',
    },
    metadata: {
      type: 'json',
      required: false,
      visibility: 'both',
      description: 'Additional metadata as key-value pairs',
    },
  },

  api: {
    url: () => 'https://api.stripe.com/v1/checkout/sessions',
    method: 'POST',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    }),
    body: (params) => {
      const formData = new URLSearchParams()

      formData.append('mode', params.mode || 'subscription')
      formData.append('line_items[0][price]', params.price_id)
      formData.append('line_items[0][quantity]', String(params.quantity || 1))
      formData.append('success_url', params.success_url)
      formData.append('cancel_url', params.cancel_url)

      if (params.client_reference_id) formData.append('client_reference_id', params.client_reference_id)
      if (params.customer) formData.append('customer', params.customer)
      else if (params.customer_email) formData.append('customer_email', params.customer_email)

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
      success: !data.error,
      output: {
        session: data,
        metadata: {
          id: data.id,
          url: data.url,
          status: data.status || data.payment_status,
        },
      },
    }
  },

  outputs: {
    session: {
      type: 'json',
      description: 'The Checkout Session object',
    },
    metadata: {
      type: 'json',
      description: 'Session ID, URL, and status',
    },
  },
}
