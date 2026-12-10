import type { DypaiAction } from '../../types'

export const polarUpdateCustomer: DypaiAction = {
  key: 'polar_update_customer',
  label: 'Polar: Update Customer',
  description: 'Update an existing customer',
  version: '0.0.1',

  inputs: {
    apiKey: { type: 'string', required: true, visibility: 'user', description: 'Polar API access token' },
    customer_id: { type: 'string', required: true, visibility: 'both', description: 'Customer ID to update' },
    email: { type: 'string', required: false, visibility: 'both', description: 'New email address' },
    name: { type: 'string', required: false, visibility: 'both', description: 'New full name' },
    external_id: { type: 'string', required: false, visibility: 'both', description: 'Customer ID in your system' },
  },

  api: {
    url: (params) => `https://api.polar.sh/v1/customers/${params.customer_id}`,
    method: 'PATCH',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/json',
    }),
    body: (params) => {
      const payload: Record<string, any> = {}
      if (params.email) payload.email = params.email
      if (params.name) payload.name = params.name
      if (params.external_id) payload.external_id = params.external_id
      return { body: JSON.stringify(payload) }
    },
  },

  mapResponse: async (response) => {
    const data = (await response.json()) as any
    return { success: true, output: { customer: data } }
  },

  outputs: {
    customer: { type: 'json', description: 'Updated customer object' },
  },
}
