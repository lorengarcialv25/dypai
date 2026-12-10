import type { CustomerResponse, RetrieveCustomerParams } from './types'
import type { DypaiAction } from '../../types'

export const dypaiRetrieveCustomerIntegration: DypaiAction<RetrieveCustomerParams, CustomerResponse> = {
  key: 'stripe_retrieve_customer',
  label: 'Stripe: Retrieve Customer',
  description: 'Retrieve an existing customer by ID',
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
  },

  api: {
    url: (params) => `https://api.stripe.com/v1/customers/${params.id}`,
    method: 'GET',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    }),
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
      description: 'The retrieved customer object',
    },
    metadata: {
      type: 'json',
      description: 'Customer metadata',
    },
  },
}
