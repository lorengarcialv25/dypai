import type { CreateProductParams, ProductResponse } from './types'
import type { DypaiAction } from '../../types'

export const dypaiCreateProductIntegration: DypaiAction<CreateProductParams, ProductResponse> = {
  key: 'stripe_create_product',
  label: 'Stripe: Create Product',
  description: 'Create a new product',
  version: '0.0.1',

  inputs: {
    apiKey: {
      type: 'string',
      required: true,
      visibility: 'user',
      description: 'Stripe secret API key (sk_...)',
    },
    name: {
      type: 'string',
      required: true,
      visibility: 'both',
      description: 'Product name',
    },
    description: {
      type: 'string',
      required: false,
      visibility: 'both',
      description: 'Product description',
    },
    active: {
      type: 'boolean',
      required: false,
      visibility: 'both',
      description: 'Whether the product is active',
    },
    images: {
      type: 'json',
      required: false,
      visibility: 'both',
      description: 'Array of image URLs for the product',
    },
    metadata: {
      type: 'json',
      required: false,
      visibility: 'both',
      description: 'Additional metadata as key-value pairs',
    },
  },

  api: {
    url: () => 'https://api.stripe.com/v1/products',
    method: 'POST',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    }),
    body: (params) => {
      const formData = new URLSearchParams()

      formData.append('name', params.name)
      if (params.description) formData.append('description', params.description)
      if (params.active !== undefined) formData.append('active', String(params.active))

      if (params.images) {
        params.images.forEach((image: string, index: number) => {
          formData.append(`images[${index}]`, image)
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
        product: data,
        metadata: {
          id: data.id,
          name: data.name,
          active: data.active,
        },
      },
    }
  },

  outputs: {
    product: {
      type: 'json',
      description: 'The created product object',
    },
    metadata: {
      type: 'json',
      description: 'Product metadata',
    },
  },
}
