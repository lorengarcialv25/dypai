import type { EventResponse, RetrieveEventParams } from './types'
import type { DypaiAction } from '../../types'

export const dypaiRetrieveEventIntegration: DypaiAction<RetrieveEventParams, EventResponse> = {
  key: 'stripe_retrieve_event',
  label: 'Stripe: Retrieve Event',
  description: 'Retrieve an existing event by ID',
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
      description: 'Event ID (e.g., evt_1234567890)',
    },
  },

  api: {
    url: (params) => `https://api.stripe.com/v1/events/${params.id}`,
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
        event: data,
        metadata: {
          id: data.id,
          type: data.type,
          created: data.created,
        },
      },
    }
  },

  outputs: {
    event: {
      type: 'json',
      description: 'The retrieved event object',
    },
    metadata: {
      type: 'json',
      description: 'Event metadata including ID, type, and created timestamp',
    },
  },
}
