import type { DypaiAction } from '../../types'

export const polarGetProduct: DypaiAction = {
  key: 'polar_get_product',
  label: 'Polar: Get Product',
  description: 'Retrieve a product by ID',
  version: '0.0.1',

  inputs: {
    apiKey: { type: 'string', required: true, visibility: 'user', description: 'Polar API access token' },
    product_id: { type: 'string', required: true, visibility: 'both', description: 'Product ID' },
  },

  api: {
    url: (params) => `https://api.polar.sh/v1/products/${params.product_id}`,
    method: 'GET',
    headers: (params) => ({ Authorization: `Bearer ${params.apiKey}` }),
  },

  mapResponse: async (response) => {
    const data = (await response.json()) as any
    return { success: true, output: { product: data } }
  },

  outputs: {
    product: { type: 'json', description: 'Product object' },
  },
}
