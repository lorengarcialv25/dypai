import type { DypaiAction } from '../../types'

export const dypaiCreateBillingPortalSessionIntegration: DypaiAction = {
  key: 'stripe_create_billing_portal_session',
  label: 'Stripe: Create Billing Portal Session',
  description: 'Create a Stripe Customer Portal session so customers can manage subscriptions, invoices, and payment methods',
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
      description: 'Stripe Customer ID (cus_...)',
    },
    return_url: {
      type: 'string',
      required: true,
      visibility: 'both',
      description: 'URL to redirect after the customer exits the billing portal',
    },
    configuration: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Optional Stripe Billing Portal configuration ID (bpc_...)',
    },
    locale: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Optional portal locale (for example auto, en, es)',
      default: 'auto',
    },
  },

  api: {
    url: () => 'https://api.stripe.com/v1/billing_portal/sessions',
    method: 'POST',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    }),
    body: (params) => {
      const formData = new URLSearchParams()

      formData.append('customer', params.customer)
      formData.append('return_url', params.return_url)
      if (params.configuration) formData.append('configuration', params.configuration)
      if (params.locale) formData.append('locale', params.locale)

      return { body: formData.toString() }
    },
  },

  mapResponse: async (response) => {
    const data = (await response.json()) as any
    return {
      success: !data.error,
      output: {
        portal_session: data,
        metadata: {
          id: data.id,
          url: data.url,
          customer: data.customer,
        },
      },
    }
  },

  outputs: {
    portal_session: {
      type: 'json',
      description: 'The Stripe Billing Portal Session object',
    },
    metadata: {
      type: 'json',
      description: 'Portal session ID, URL, and customer ID',
    },
  },
}
