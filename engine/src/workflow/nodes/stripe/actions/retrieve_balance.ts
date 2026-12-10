import type { DypaiAction } from '../../types';

export const dypaiRetrieveBalanceIntegration: DypaiAction<any, any> = {
  key: 'stripe_retrieve_balance',
  label: 'Stripe: Retrieve Balance',
  description: 'Retrieve the current account balance',
  version: '0.0.1',
  inputs: {
    apiKey: {
      type: 'string',
      required: true,
      visibility: 'user',
      description: 'Stripe API key',
    },
  },
  api: {
    url: () => 'https://api.stripe.com/v1/balance',
    method: 'GET',
    headers: (params) => ({
      Authorization: `Bearer ${params.apiKey}`,
    }),
    body: () => null,
  },
  mapResponse: async (response) => {
    const data = (await response.json()) as any;
    return {
      success: true,
      output: data,
    };
  },
  outputs: {
    available: { type: 'array', description: 'Available balance' },
    pending: { type: 'array', description: 'Pending balance' },
  },
};
