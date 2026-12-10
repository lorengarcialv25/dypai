import type { DypaiAction } from '../../types'

export const polarGetOrganization: DypaiAction = {
  key: 'polar_get_organization',
  label: 'Polar: Get Organization',
  description: 'Retrieve the organization linked to the current API token',
  version: '0.0.1',

  inputs: {
    apiKey: { type: 'string', required: true, visibility: 'user', description: 'Polar API access token' },
  },

  api: {
    url: () => 'https://api.polar.sh/v1/organizations',
    method: 'GET',
    headers: (params) => ({ Authorization: `Bearer ${params.apiKey}` }),
  },

  mapResponse: async (response) => {
    const data = (await response.json()) as any
    const org = data.items?.[0] ?? data
    return {
      success: true,
      output: {
        organization: org,
        id: org.id,
        name: org.name,
        slug: org.slug,
      },
    }
  },

  outputs: {
    organization: { type: 'json', description: 'Organization object' },
    id: { type: 'string', description: 'Organization ID' },
    name: { type: 'string', description: 'Organization name' },
    slug: { type: 'string', description: 'Organization slug' },
  },
}
