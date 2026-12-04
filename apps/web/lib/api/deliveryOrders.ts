import { apiFetch } from '@/lib/api';
import type { CustomerOrder } from '@/lib/api/customerOrders';

interface ApiResponse<T> {
  success?: boolean;
  message?: string;
  data: T;
}

export async function getDeliveryOrders(): Promise<CustomerOrder[]> {
  const response = await apiFetch<ApiResponse<CustomerOrder[]>>(
    '/api/delivery-orders',
  );
  return response.data;
}

export async function markCustomerOrderDelivered(
  id: string,
): Promise<CustomerOrder> {
  const response = await apiFetch<ApiResponse<CustomerOrder>>(
    `/api/delivery-orders/${id}/deliver`,
    { method: 'PATCH' },
  );
  return response.data;
}
