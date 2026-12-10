import type { DypaiAction } from '../../types'

export const polarUpdateProduct: DypaiAction = {
  key: 'polar_update_product',
  label: 'Polar: Update Product',
  description: 'Update an existing product',
  version: '0.0.1',

  inputs: {
    apiKey: { type: 'string', required: true, visibility: 'user', description: 'Polar API access token' },
    product_id: { type: 'string', required: true, visibility: 'both', description: 'Product ID to update' },
    name: { type: 'string', required: false, visibility: 'both', description: 'New product name' },
    description: { type: 'string', required: false, visibility: 'both', description: 'New product description' },
    is_archived: { type: 'boolean', required: false, visibility: 'both', description: 'Archive or unarchive the product' },
  },

  api: {
    url: (params) => `https://api.polar.sh/v1/products/${params.product_id}`,
    method: 'PATCH',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/json',
    }),
    body: (params) => {
      const payload: Record<string, any> = {}
      if (params.name) payload.name = params.name
      if (params.description) payload.description = params.description
      if (params.is_archived !== undefined) payload.is_archived = params.is_archived
      return { body: JSON.stringify(payload) }
    },
  },

  mapResponse: async (response) => {
    const data = (await response.json()) as any
    return { success: true, output: { product: data } }
  },

  outputs: {
    product: { type: 'json', description: 'Updated product object' },
  },
}
