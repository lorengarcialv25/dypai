import type { CancelSubscriptionParams, SubscriptionResponse } from './types'
import type { DypaiAction } from '../../types'

export const dypaiCancelSubscriptionIntegration: DypaiAction<
  CancelSubscriptionParams,
  SubscriptionResponse
> = {
  key: 'stripe_cancel_subscription',
  label: 'Stripe: Cancel Subscription',
  description: 'Cancel an active subscription',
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
      description: 'Subscription ID (e.g., sub_dypai_001)',
    },
    prorate: {
      type: 'boolean',
      required: false,
      visibility: 'both',
      description: 'Whether to prorate the cancellation',
    },
    invoice_now: {
      type: 'boolean',
      required: false,
      visibility: 'both',
      description: 'Whether to invoice immediately',
    },
  },

  api: {
    url: (params) => `https://api.stripe.com/v1/subscriptions/${params.id}`,
    method: 'DELETE',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    }),
    body: (params) => {
      const formData = new URLSearchParams()

      if (params.prorate !== undefined) {
        formData.append('prorate', String(params.prorate))
      }
      if (params.invoice_now !== undefined) {
        formData.append('invoice_now', String(params.invoice_now))
      }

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
      description: 'The canceled subscription object',
    },
    metadata: {
      type: 'json',
      description: 'Subscription metadata',
    },
  },
}
