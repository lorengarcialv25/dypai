import type { DypaiAction } from '../../types'

export const polarCreateCheckout: DypaiAction = {
  key: 'polar_create_checkout',
  label: 'Polar: Create Checkout',
  description: 'Create a checkout session for one or more products',
  version: '0.0.1',

  inputs: {
    apiKey: { type: 'string', required: true, visibility: 'user', description: 'Polar API access token' },
    products: { type: 'json', required: true, visibility: 'both', description: 'Array of product IDs to offer at checkout. The first one is selected by default. E.g. ["product-uuid-1"]' },
    customer_email: { type: 'string', required: false, visibility: 'both', description: 'Pre-fill customer email' },
    customer_name: { type: 'string', required: false, visibility: 'both', description: 'Pre-fill customer name' },
    customer_id: { type: 'string', required: false, visibility: 'both', description: 'Link to an existing Polar customer ID' },
    external_customer_id: { type: 'string', required: false, visibility: 'both', description: 'Your system\'s customer ID (creates or links a Polar customer)' },
    success_url: { type: 'string', required: false, visibility: 'both', description: 'Redirect URL after successful payment. Add {CHECKOUT_ID} to retrieve the session.' },
    discount_id: { type: 'string', required: false, visibility: 'both', description: 'ID of a discount to apply' },
    allow_discount_codes: { type: 'boolean', required: false, visibility: 'both', description: 'Allow the customer to enter discount codes', default: true },
    metadata: { type: 'json', required: false, visibility: 'both', description: 'Custom metadata key-value pairs' },
  },

  api: {
    url: () => 'https://api.polar.sh/v1/checkouts/',
    method: 'POST',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/json',
    }),
    body: (params) => {
      const payload: Record<string, any> = {
        products: Array.isArray(params.products) ? params.products : [params.products],
      }
      if (params.customer_email) payload.customer_email = params.customer_email
      if (params.customer_name) payload.customer_name = params.customer_name
      if (params.customer_id) payload.customer_id = params.customer_id
      if (params.external_customer_id) payload.external_customer_id = params.external_customer_id
      if (params.success_url) payload.success_url = params.success_url
      if (params.discount_id) payload.discount_id = params.discount_id
      if (params.allow_discount_codes !== undefined) payload.allow_discount_codes = params.allow_discount_codes
      if (params.metadata) payload.metadata = params.metadata
      return { body: JSON.stringify(payload) }
    },
  },

  mapResponse: async (response) => {
    const data = (await response.json()) as any
    return {
      success: true,
      output: {
        checkout: data,
        url: data.url,
        id: data.id,
        status: data.status,
      },
    }
  },

  outputs: {
    checkout: { type: 'json', description: 'Checkout session object' },
    url: { type: 'string', description: 'Checkout URL to redirect customer to' },
    id: { type: 'string', description: 'Checkout session ID' },
    status: { type: 'string', description: 'Checkout status (open, confirmed, succeeded, failed)' },
  },
}
