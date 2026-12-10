import type { CustomerDeleteResponse, DeleteCustomerParams } from './types'
import type { DypaiAction } from '../../types'

export const dypaiDeleteCustomerIntegration: DypaiAction<DeleteCustomerParams, CustomerDeleteResponse> = {
  key: 'stripe_delete_customer',
  label: 'Stripe: Delete Customer',
  description: 'Permanently delete a customer',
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
    method: 'DELETE',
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
        deleted: data.deleted,
        id: data.id,
        metadata: {
          id: data.id,
          deleted: data.deleted,
        },
      },
    }
  },

  outputs: {
    deleted: {
      type: 'boolean',
      description: 'Whether the customer was deleted',
    },
    id: {
      type: 'string',
      description: 'The ID of the deleted customer',
    },
    metadata: {
      type: 'json',
      description: 'Deletion metadata',
    },
  },
}
