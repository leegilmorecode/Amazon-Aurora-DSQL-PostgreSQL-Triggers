import { updateOrder } from '@adapters/secondary/dsql-adapter';
import { canTransitionTo, type OrderStatus } from '@domain/order';
import type { UpdateOrder } from '@dto/update-order';
import { ValidationError } from '@errors/validation-error';
import { logger } from '@shared';

export interface UpdateOrderResult {
  orderId: string;
  status: OrderStatus;
  totalPence: number;
  updatedBy: string;
}

export class OrderNotFoundError extends Error {
  constructor(orderId: string) {
    super(`No order with id ${orderId}`);
    this.name = 'OrderNotFoundError';
  }
}

/**
 * Changes an order: its status, its item quantities, or both.
 *
 * Nothing in here writes the audit trail. The order and its items are updated, and the
 * `AFTER UPDATE` triggers record what the rows looked like before and after, in the same
 * transaction. If the audit write fails, the customer's order change fails with it, which
 * for an audit trail is the behaviour we want.
 *
 * We deliberately don't write an outbox row here either. That stays a decision the
 * application makes, in code, for the events it means to publish.
 */
export async function updateOrderUseCase(
  orderId: string,
  { updatedBy, status, items }: UpdateOrder,
): Promise<UpdateOrderResult> {
  const updated = await updateOrder(
    { orderId, updatedBy, status, items },
    // run against the row as it was read inside the transaction, so two support agents
    // can't both move the same order out of PLACED
    ({ status: currentStatus }) => {
      if (!canTransitionTo(currentStatus as OrderStatus, status!)) {
        throw new ValidationError(
          `An order cannot move from ${currentStatus} to ${status}`,
        );
      }
      return status!;
    },
  );

  if (!updated) throw new OrderNotFoundError(orderId);

  logger.info('order updated', {
    orderId,
    status: updated.status,
    totalPence: updated.totalPence,
    itemsChanged: items?.length ?? 0,
  });

  return {
    orderId: updated.id,
    status: updated.status as OrderStatus,
    totalPence: updated.totalPence,
    updatedBy,
  };
}
