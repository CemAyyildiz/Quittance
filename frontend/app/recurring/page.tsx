'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { recurringApi } from '@/lib/api';
import { useWalletStore } from '@/lib/store';
import WalletConnect from '@/components/WalletConnect';

interface RecurringCharge {
  invoiceId: string;
  period: number;
  amount: number;
  assetCode: string;
  payerPublicKey: string;
  txHash: string;
  ledger: number;
  chargedAt?: string;
  proof: string;
}

interface RecurringSubscription {
  subscriptionId: string;
  sellerPublicKey: string;
  chargeCount: number;
  totalCharged: number;
  charges: RecurringCharge[];
}

export default function RecurringPage() {
  const { publicKey, connected } = useWalletStore();
  const [subscriptions, setSubscriptions] = useState<RecurringSubscription[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);

  const load = useCallback(async () => {
    if (!publicKey) return;
    setLoading(true);
    setError(false);
    try {
      const result = await recurringApi.getSubscriptions(publicKey);
      setSubscriptions(result.data || []);
    } catch (loadError) {
      console.error('Failed to load recurring subscriptions:', loadError);
      setError(true);
    } finally {
      setLoading(false);
    }
  }, [publicKey]);

  useEffect(() => {
    if (!connected || !publicKey) {
      setSubscriptions([]);
      return;
    }
    void load();
  }, [connected, publicKey, load]);

  return (
    <div className="min-h-screen bg-gray-50">
      <header className="border-b border-gray-200 bg-white">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 py-4 flex items-center justify-between">
          <Link href="/dashboard" className="font-display text-xl text-[var(--ink)]">
            Quittance
          </Link>
          <Link href="/dashboard" className="text-sm text-gray-600 hover:text-gray-900">
            Back to dashboard
          </Link>
        </div>
      </header>

      <main className="max-w-5xl mx-auto px-4 sm:px-6 py-8">
        <h1 className="text-2xl font-bold text-gray-900 mb-2">Recurring subscriptions</h1>
        <p className="text-gray-600 mb-6">
          Subscriptions are created on the recurring invoice contract. Each successful charge
          appears here as a paid invoice with its proof.
        </p>

        {!connected || !publicKey ? (
          <div className="card text-center py-12">
            <p className="text-gray-600 mb-4">Connect your wallet to view your subscriptions.</p>
            <div className="flex justify-center">
              <WalletConnect />
            </div>
          </div>
        ) : loading ? (
          <div className="card py-10 text-center text-gray-600" role="status">
            Loading subscriptions...
          </div>
        ) : error ? (
          <div className="card py-10 text-center text-red-600" role="alert">
            Could not load subscriptions.
            <button type="button" onClick={() => void load()} className="btn btn-primary ml-3">
              Try again
            </button>
          </div>
        ) : subscriptions.length === 0 ? (
          <div className="card py-10 text-center text-gray-600">
            No recurring subscriptions with charges yet.
          </div>
        ) : (
          <div className="space-y-6">
            {subscriptions.map((subscription) => (
              <section key={subscription.subscriptionId} className="card">
                <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
                  <h2 className="text-lg font-semibold text-gray-900">
                    Subscription #{subscription.subscriptionId}
                  </h2>
                  <span className="text-sm text-gray-600">
                    {subscription.chargeCount} charge
                    {subscription.chargeCount === 1 ? '' : 's'} ·{' '}
                    {subscription.totalCharged} total
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="min-w-full text-sm">
                    <thead>
                      <tr className="text-left text-gray-500 border-b border-gray-200">
                        <th className="py-2 pr-4">Period</th>
                        <th className="py-2 pr-4">Amount</th>
                        <th className="py-2 pr-4">Asset</th>
                        <th className="py-2 pr-4">Invoice</th>
                        <th className="py-2 pr-4">Transaction proof</th>
                      </tr>
                    </thead>
                    <tbody>
                      {subscription.charges.map((charge) => (
                        <tr key={charge.invoiceId} className="border-b border-gray-100">
                          <td className="py-2 pr-4">{charge.period}</td>
                          <td className="py-2 pr-4">{charge.amount}</td>
                          <td className="py-2 pr-4">{charge.assetCode}</td>
                          <td className="py-2 pr-4">
                            <Link
                              href={`/invoice/${charge.invoiceId}`}
                              className="text-cyan-700 underline"
                            >
                              {charge.invoiceId}
                            </Link>
                          </td>
                          <td className="py-2 pr-4 font-mono text-xs break-all">
                            {charge.proof || charge.txHash}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            ))}
          </div>
        )}
      </main>
    </div>
  );
}
