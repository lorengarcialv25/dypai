import type { ResumeSubscriptionParams, SubscriptionResponse } from './types'
import type { DypaiAction } from '../../types'

export const dypaiResumeSubscriptionIntegration: DypaiAction<
  ResumeSubscriptionParams,
  SubscriptionResponse
> = {
  key: 'stripe_resume_subscription',
  label: 'Stripe: Resume Subscription',
  description: 'Resume a subscription that was scheduled for cancellation',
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
      description: 'Subscription ID (e.g., sub_1234567890)',
    },
  },

  api: {
    url: (params) => `https://api.stripe.com/v1/subscriptions/${params.id}/resume`,
    method: 'POST',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    }),
    body: () => {
      const formData = new URLSearchParams()
      return { body: formData.toString() }
    },
  },

  mapResponse: async (response) => {
    const data = (await response.json()) as any
    return {
      success: true,
      output: {
        subscription: data,
        metadata: {
          id: data.id,
          status: data.status,
          customer: data.customer,
        },
      },
    }
  },

  outputs: {
    subscription: {
      type: 'json',
      description: 'The resumed subscription object',
    },
    metadata: {
      type: 'json',
      description: 'Subscription metadata including ID, status, and customer',
    },
  },
}
