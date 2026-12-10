import type { CreateCustomerParams, CustomerResponse } from './types'
import type { DypaiAction } from '../../types'

export const dypaiCreateCustomerIntegration: DypaiAction<CreateCustomerParams, CustomerResponse> = {
  key: 'stripe_create_customer',
  label: 'Stripe: Create Customer',
  description: 'Create a new customer',
  version: '0.0.1',

  inputs: {
    apiKey: {
      type: 'string',
      required: true,
      visibility: 'user',
      description: 'Stripe secret API key (sk_...)',
    },
    email: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Customer email address',
    },
    name: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Customer full name',
    },
    phone: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Customer phone number',
    },
    description: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Customer description',
    },
    address: {
      type: 'json',
      required: false,
      visibility: 'both',
      description: 'Customer address object',
    },
    metadata: {
      type: 'json',
      required: false,
      visibility: 'both',
      description: 'Additional metadata as key-value pairs',
    },
    payment_method: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Payment method ID to attach',
    },
  },

  api: {
    url: () => 'https://api.stripe.com/v1/customers',
    method: 'POST',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    }),
    body: (params) => {
      const formData = new URLSearchParams()

      if (params.email) formData.append('email', params.email)
      if (params.name) formData.append('name', params.name)
      if (params.phone) formData.append('phone', params.phone)
      if (params.description) formData.append('description', params.description)
      if (params.payment_method) formData.append('payment_method', params.payment_method)

      if (params.address) {
        Object.entries(params.address).forEach(([key, value]) => {
          if (value) formData.append(`address[${key}]`, String(value))
        })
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
        customer: data,
        metadata: {
          id: data.id,
          email: data.email,
          name: data.name,
        },
      },
    }
  },

  outputs: {
    customer: {
      type: 'json',
      description: 'The created customer object',
    },
    metadata: {
      type: 'json',
      description: 'Customer metadata',
    },
  },
}
