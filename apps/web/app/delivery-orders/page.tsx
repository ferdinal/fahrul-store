'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import type { CustomerOrder } from '@/lib/api/customerOrders';
import {
  getDeliveryOrders,
  markCustomerOrderDelivered,
} from '@/lib/api/deliveryOrders';
import { useAuthStore } from '@/store/authStore';

type DeliveryTab = 'fulfilled' | 'delivered' | 'completed';
const deliveryOrdersKey = ['delivery-orders', 'list'] as const;

function customerName(order: CustomerOrder) {
  return [order.buyer.firstName, order.buyer.lastName].filter(Boolean).join(' ') || '-';
}

export default function DeliveryOrdersPage() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const user = useAuthStore((state) => state.user);
  const hasHydrated = useAuthStore((state) => state.hasHydrated);
  const logout = useAuthStore((state) => state.logout);
  const [tab, setTab] = useState<DeliveryTab>('fulfilled');
  const [actionError, setActionError] = useState('');

  useEffect(() => {
    if (!hasHydrated) return;
    if (!user) {
      router.replace('/login');
    } else if (user.role !== 'delivery') {
      router.replace('/login');
    }
  }, [hasHydrated, user, router]);

  const ordersQuery = useQuery({
    queryKey: deliveryOrdersKey,
    queryFn: getDeliveryOrders,
    enabled: hasHydrated && user?.role === 'delivery',
    refetchInterval: 60_000,
  });

  const deliverMutation = useMutation({
    mutationFn: markCustomerOrderDelivered,
    onSuccess: async () => {
      setActionError('');
      await queryClient.invalidateQueries({ queryKey: deliveryOrdersKey });
    },
    onError: (error) => {
      setActionError(
        error instanceof Error ? error.message : 'Gagal mengubah status order.',
      );
    },
  });

  const orders = ordersQuery.data ?? [];
  const fulfilledOrders = useMemo(
    () => orders.filter((order) => order.status === 'fulfilled'),
    [orders],
  );
  const deliveredOrders = useMemo(
    () => orders.filter((order) => order.status === 'delivered'),
    [orders],
  );
  const completedOrders = useMemo(
    () => orders.filter((order) => order.status === 'completed'),
    [orders],
  );
  const visibleOrders =
    tab === 'fulfilled'
      ? fulfilledOrders
      : tab === 'delivered'
        ? deliveredOrders
        : completedOrders;

  function handleLogout() {
    logout();
    router.replace('/login');
  }

  if (!hasHydrated || user?.role !== 'delivery') {
    return (
      <main className="flex min-h-screen items-center justify-center bg-slate-100 text-slate-600">
        Memuat halaman...
      </main>
    );
  }

  return (
    <main className="min-h-dvh overflow-x-hidden bg-white text-slate-900">
      <div className="mx-auto w-full max-w-5xl space-y-5 px-2 py-4 sm:px-3 sm:py-6">
        <section className="relative overflow-hidden rounded-2xl bg-white px-1 py-2">
          <div className="pointer-events-none absolute -right-8 -top-10 h-28 w-64 rotate-[32deg] bg-gradient-to-r from-red-600 to-blue-800 opacity-95" />
          <div className="relative flex items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="flex size-12 items-center justify-center rounded-full bg-[#102b59] text-lg font-black text-white shadow-sm">FS</div>
              <p className="text-xl font-extrabold tracking-tight text-[#102b59]">Fahrul Store</p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void ordersQuery.refetch()}
                disabled={ordersQuery.isFetching}
                className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-50"
              >
                {ordersQuery.isFetching ? 'Memuat...' : 'Refresh'}
              </button>
              <button
                type="button"
                onClick={handleLogout}
                className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-50"
              >
                Logout
              </button>
            </div>
          </div>
          <div className="relative mt-7">
            <h1 className="text-3xl font-extrabold leading-tight tracking-tight text-[#101d3b] sm:text-4xl">
              Halo, {user.username || 'Delivery'}
            </h1>
            <p className="mt-1 text-2xl font-bold text-[#101d3b] sm:text-3xl">
              Siap <span className="text-red-600">mengantar!</span>
            </p>
            <div className="mt-2 h-1 w-28 rounded-full bg-red-600" />
          </div>
        </section>

        <nav aria-label="Status pengiriman" className="flex gap-5 overflow-x-auto border-b border-slate-200 px-1">
          {([
            ['fulfilled', 'Fulfilled', fulfilledOrders.length],
            ['delivered', 'Delivered', deliveredOrders.length],
            ['completed', 'Completed', completedOrders.length],
          ] as const).map(([value, label, count]) => (
            <button
              key={value}
              type="button"
              onClick={() => setTab(value)}
              className={`relative shrink-0 py-3 text-sm font-semibold transition ${
                tab === value
                  ? 'text-blue-700'
                  : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              {label} <span className="ml-1 rounded-full bg-slate-100 px-2 py-0.5 text-xs">{count}</span>
              {tab === value && <span className="absolute inset-x-0 -bottom-px h-[3px] rounded-full bg-blue-700" />}
            </button>
          ))}
        </nav>

        {actionError && (
          <div role="alert" className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
            {actionError}
          </div>
        )}

        {ordersQuery.isLoading ? (
          <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-slate-500">Memuat order...</div>
        ) : ordersQuery.isError ? (
          <div role="alert" className="rounded-xl border border-red-200 bg-white p-6 text-center text-red-700">
            {ordersQuery.error instanceof Error ? ordersQuery.error.message : 'Gagal mengambil order.'}
          </div>
        ) : visibleOrders.length === 0 ? (
          <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-slate-500">
            Belum ada order berstatus {tab}.
          </div>
        ) : (
          <div className="grid gap-2.5">
            {visibleOrders.map((order: CustomerOrder) => (
              <article key={order._id} className="flex flex-col gap-2 rounded-2xl border border-slate-200 border-l-4 border-l-blue-700 bg-white p-3 shadow-sm sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] font-semibold text-slate-500">
                    <span>Packing: <span className="text-slate-800">{order.packagingCode || '-'}</span></span>
                    <span>Order: <span className="text-slate-800">{order.orderNumber || '-'}</span></span>
                    <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${tab === 'fulfilled' ? 'bg-violet-100 text-violet-700' : tab === 'delivered' ? 'bg-blue-100 text-blue-700' : 'bg-green-100 text-green-700'}`}>
                      {tab === 'fulfilled' ? 'Fulfilled' : tab === 'delivered' ? 'Delivered' : 'Completed'}
                    </span>
                  </div>
                  <h3 className="truncate text-sm font-bold text-[#101d3b]">{customerName(order)}</h3>
                  <p className="line-clamp-2 text-xs leading-4 text-slate-500">
                    {[order.shippingAddress.address1, order.shippingAddress.address2, order.shippingAddress.city, order.shippingAddress.state, order.shippingAddress.zip, order.shippingAddress.country]
                      .filter(Boolean)
                      .join(', ') || 'Alamat belum tersedia'}
                  </p>
                </div>
                {tab === 'fulfilled' && (
                  <button
                    type="button"
                    onClick={() => deliverMutation.mutate(order._id)}
                    disabled={deliverMutation.isPending}
                    className="shrink-0 rounded-xl bg-red-600 px-4 py-2 text-sm font-bold text-white transition hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {deliverMutation.isPending && deliverMutation.variables === order._id ? 'Memproses...' : 'Deliver'}
                  </button>
                )}
              </article>
            ))}
          </div>
        )}
      </div>
    </main>
  );
}
