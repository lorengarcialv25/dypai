import type { DypaiAction } from '../../types'

export const polarCreateCustomer: DypaiAction = {
  key: 'polar_create_customer',
  label: 'Polar: Create Customer',
  description: 'Create a new customer in Polar',
  version: '0.0.1',

  inputs: {
    apiKey: { type: 'string', required: true, visibility: 'user', description: 'Polar API access token' },
    email: { type: 'string', required: true, visibility: 'both', description: 'Customer email address' },
    name: { type: 'string', required: false, visibility: 'both', description: 'Customer full name' },
    external_id: { type: 'string', required: false, visibility: 'both', description: 'Customer ID in your system (e.g. your DB user ID)' },
    organization_id: { type: 'string', required: false, visibility: 'both', description: 'Organization ID (defaults to token org)' },
  },

  api: {
    url: () => 'https://api.polar.sh/v1/customers/',
    method: 'POST',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/json',
    }),
    body: (params) => {
      const payload: Record<string, any> = { email: params.email }
      if (params.name) payload.name = params.name
      if (params.external_id) payload.external_id = params.external_id
      if (params.organization_id) payload.organization_id = params.organization_id
      return { body: JSON.stringify(payload) }
    },
  },

  mapResponse: async (response) => {
    const data = (await response.json()) as any
    return { success: true, output: { customer: data } }
  },

  outputs: {
    customer: { type: 'json', description: 'Created customer object' },
  },
}
