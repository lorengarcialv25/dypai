import type { DypaiAction } from '../../types'

export const polarGetCustomer: DypaiAction = {
  key: 'polar_get_customer',
  label: 'Polar: Get Customer',
  description: 'Retrieve a customer by ID',
  version: '0.0.1',

  inputs: {
    apiKey: { type: 'string', required: true, visibility: 'user', description: 'Polar API access token' },
    customer_id: { type: 'string', required: true, visibility: 'both', description: 'Customer ID' },
  },

  api: {
    url: (params) => `https://api.polar.sh/v1/customers/${params.customer_id}`,
    method: 'GET',
    headers: (params) => ({ Authorization: `Bearer ${params.apiKey}` }),
  },

  mapResponse: async (response) => {
    const data = (await response.json()) as any
    return { success: true, output: { customer: data } }
  },

  outputs: {
    customer: { type: 'json', description: 'Customer object' },
  },
}
