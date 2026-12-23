/**
 * The handful of calls the send script makes against the deployed api.
 */

export interface ApiResult<T> {
  ok: boolean;
  status: number;
  body: T & { message?: string };
}

async function call<T>(url: string, init?: RequestInit): Promise<ApiResult<T>> {
  const response = await fetch(url, init);
  const body = (await response.json()) as T & { message?: string };

  return { ok: response.ok, status: response.status, body };
}

export interface PlacedOrder {
  orderId?: string;
  eventId?: string;
}

export function placeOrder(
  apiUrl: string,
  body: Record<string, unknown>,
): Promise<ApiResult<PlacedOrder>> {
  return call<PlacedOrder>(`${apiUrl}/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export interface UpdatedOrder {
  orderId?: string;
  status?: string;
  totalPence?: number;
}

export function updateOrder(
  apiUrl: string,
  orderId: string,
  body: Record<string, unknown>,
): Promise<ApiResult<UpdatedOrder>> {
  return call<UpdatedOrder>(`${apiUrl}/orders/${orderId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export interface FieldChange {
  column: string;
  from: unknown;
  to: unknown;
}

export interface HistoryEntry {
  at: string;
  entity: 'order' | 'order_item';
  entityId: string;
  op: 'c' | 'u' | 'd';
  changes: FieldChange[];
}

export interface OrderHistory {
  orderId?: string;
  history?: HistoryEntry[];
}

export function getOrderHistory(
  apiUrl: string,
  orderId: string,
): Promise<ApiResult<OrderHistory>> {
  return call<OrderHistory>(`${apiUrl}/orders/${orderId}/history`);
}
