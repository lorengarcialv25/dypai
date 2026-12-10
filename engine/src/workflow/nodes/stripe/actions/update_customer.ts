import type { CustomerResponse, UpdateCustomerParams } from './types'
import type { DypaiAction } from '../../types'

export const dypaiUpdateCustomerIntegration: DypaiAction<UpdateCustomerParams, CustomerResponse> = {
  key: 'stripe_update_customer',
  label: 'Stripe: Update Customer',
  description: 'Update an existing customer',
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
      description: 'Customer ID (e.g., cus_dypai_001)',
    },
    email: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Updated email address',
    },
    name: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Updated name',
    },
    phone: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Updated phone number',
    },
    description: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Updated description',
    },
    address: {
      type: 'json',
      required: false,
      visibility: 'both',
      description: 'Updated address object',
    },
    metadata: {
      type: 'json',
      required: false,
      visibility: 'both',
      description: 'Updated metadata',
    },
  },

  api: {
    url: (params) => `https://api.stripe.com/v1/customers/${params.id}`,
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
      description: 'The updated customer object',
    },
    metadata: {
      type: 'json',
      description: 'Customer metadata',
    },
  },
}
