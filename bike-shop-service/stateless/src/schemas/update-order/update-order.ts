import { orderStatuses } from '@domain/order';
import { z } from 'zod';

// the order id comes off the path, so it is validated before anything touches the database
export const orderPathSchema = z.object({
  orderId: z.uuid(),
});

const itemQuantitySchema = z.strictObject({
  id: z.uuid(),
  quantity: z.int().min(1).max(100),
});

/**
 * The PATCH /orders/{orderId} request body.
 *
 * `updatedBy` is required on every change, as an audit trail that records what changed but
 * not who asked for it answers half the question. It is written to the orders row, and the
 * trigger copies the row, so the audit picks it up without knowing anything about actors.
 *
 * Either a status, some item quantities, or both: a request that changes nothing would
 * write no audit row (the update trigger's WHEN guard sees an identical row and skips it),
 * so we reject it here rather than return a misleading 200.
 */
export const updateOrderSchema = z
  .strictObject({
    updatedBy: z.string().trim().min(1).max(64),
    status: z.enum(orderStatuses).optional(),
    items: z.array(itemQuantitySchema).min(1).max(50).optional(),
  })
  .refine(({ status, items }) => status !== undefined || items !== undefined, {
    message: 'Provide a status, some items, or both',
  });
