import {
  createDsqlDb,
  orderItems,
  orderItemsAudit,
  orders,
  ordersAudit,
  outbox,
} from '@db';
import type { AuditEntity, AuditOp, AuditRecord } from '@domain/order-history';
import type { CreateOrder } from '@dto/order';
import { ValidationError } from '@errors/validation-error';
import type { OrderCreatedEvent } from '@dto/order-created-event';
import {
  orderCreatedEventName,
  orderCreatedEventVersion,
} from '@schemas/order-created-event';
import { logger } from '@shared/logger';
import { and, eq } from 'drizzle-orm';

// the database (and its connection pool) is created once per execution environment and
// reused across invocations, so a warm function doesn't sign a new token or reconnect
const db = createDsqlDb();

interface NewOrder {
  order: Omit<CreateOrder, 'items'> & { totalPence: number; status: string };
  items: CreateOrder['items'];
  // built from the committed order id, so it is created inside the transaction
  toEvent: (orderId: string) => OrderCreatedEvent;
}

/**
 * Writes the order, its items and its business event in one transaction, and returns the
 * ids aurora dsql generated.
 *
 * This is the whole point of the outbox: either the order and the event are both
 * committed, or neither is. There is no window in which we have saved the order but
 * failed to publish the event (or the other way round).
 *
 * Aurora dsql uses optimistic concurrency control, so nothing blocks and conflicts come
 * back as SQLSTATE 40001: OC000 at commit when two transactions wrote the same row, or
 * OC001 part way through when a migration has moved the schema under a cached catalog.
 * This function only ever inserts new rows with generated ids, so OC000 is close to
 * unreachable here; OC001 during a deploy is the case that actually happens.
 *
 * Either way `transactionWithRetry` re-runs the whole callback, which is safe because the
 * callback has no side effects: it only writes rows, which are rolled back with
 * everything else. The event is a row, not a PutEvents call, which is exactly why this
 * can be retried at all.
 */
export async function insertOrderWithEvent({
  order,
  items,
  toEvent,
}: NewOrder): Promise<{ orderId: string; eventId: string }> {
  return db.transactionWithRetry(
    async (tx) => {
      const [inserted] = await tx
        .insert(orders)
        .values({
          customerId: order.customerId,
          currency: order.currency,
          totalPence: order.totalPence,
          shippingCountry: order.shippingCountry,
          status: order.status,
        })
        // gen_random_uuid() runs in the database, so we read the id back
        .returning({ id: orders.id });

      const orderId = inserted.id;

      await tx.insert(orderItems).values(
        items.map((item) => ({
          orderId,
          sku: item.sku,
          name: item.name,
          category: item.category,
          quantity: item.quantity,
          unitPricePence: item.unitPricePence,
        })),
      );

      const [event] = await tx
        .insert(outbox)
        .values({
          eventType: orderCreatedEventName,
          eventVersion: orderCreatedEventVersion,
          aggregateId: orderId,
          payload: toEvent(orderId),
        })
        .returning({ id: outbox.id });

      return { orderId, eventId: event.id };
    },
    // repeatable read is the only isolation level aurora dsql documents for BEGIN and
    // START TRANSACTION, so this is explicit rather than a choice. it also isn't quite
    // postgres's repeatable read: dsql takes the snapshot at BEGIN, where postgres waits
    // for the first statement that needs one
    { isolationLevel: 'repeatable read' },
    {
      onRetry: (_error, attempt, maxAttempts) =>
        logger.warn('transaction conflicted, retrying', {
          attempt,
          maxAttempts,
        }),
    },
  );
}

export interface OrderRow {
  id: string;
  customerId: string;
  currency: string;
  totalPence: number;
  shippingCountry: string;
  status: string;
  updatedBy: string | null;
}

export interface OrderItemQuantity {
  id: string;
  quantity: number;
}

export class UnknownOrderItemError extends ValidationError {
  constructor(orderItemId: string, orderId: string) {
    super(`Order ${orderId} has no item with id ${orderItemId}`);
  }
}

export interface OrderUpdate {
  orderId: string;
  updatedBy: string;
  status?: string;
  items?: OrderItemQuantity[];
}

/**
 * Applies a change to an order and, where asked, to its item quantities, in one
 * transaction. Returns the order as it now stands, or null if there was no such order.
 *
 * Nothing here writes an audit row. The `AFTER UPDATE` triggers on `orders` and
 * `order_items` do that, inside the same transaction and the same statement, which is the
 * whole point: there is no path through this function, or through any other function
 * someone adds later, that changes an order without the change being recorded.
 *
 * `decide` is given the order as it is and returns the status to write, so the rule about
 * which transitions are allowed stays in the domain and is applied against a row read
 * inside the transaction (and read again on a retry).
 */
export async function updateOrder(
  { orderId, updatedBy, status, items }: OrderUpdate,
  decide: (order: OrderRow) => string,
): Promise<OrderRow | null> {
  return db.transactionWithRetry(
    async (tx) => {
      const [current] = await tx
        .select()
        .from(orders)
        .where(eq(orders.id, orderId))
        .limit(1);

      if (!current) return null;

      const nextStatus =
        status === undefined ? current.status : decide(current as OrderRow);

      // the item quantities first, so the order total we write below is the one the
      // items add up to. the order_id is in the predicate as well as the item id, so one
      // customer's request can never move another customer's line
      for (const { id, quantity } of items ?? []) {
        const changed = await tx
          .update(orderItems)
          .set({ quantity })
          .where(and(eq(orderItems.id, id), eq(orderItems.orderId, orderId)))
          .returning({ id: orderItems.id });

        // an id which isn't on this order matches nothing, which would otherwise be a
        // silent no-op with an audit row for the order and none for the item
        if (changed.length === 0) throw new UnknownOrderItemError(id, orderId);
      }

      const lines = await tx
        .select({
          quantity: orderItems.quantity,
          unitPricePence: orderItems.unitPricePence,
        })
        .from(orderItems)
        .where(eq(orderItems.orderId, orderId));

      const totalPence = lines.reduce(
        (total, line) => total + line.quantity * line.unitPricePence,
        0,
      );

      const [updated] = await tx
        .update(orders)
        .set({ status: nextStatus, totalPence, updatedBy })
        .where(eq(orders.id, orderId))
        .returning();

      return updated as OrderRow;
    },
    { isolationLevel: 'repeatable read' },
    {
      onRetry: (_error, attempt, maxAttempts) =>
        logger.warn('transaction conflicted, retrying', {
          attempt,
          maxAttempts,
        }),
    },
  );
}

/**
 * Reads the audit trail for one order: its own changes and its items' changes.
 *
 * Two queries rather than a `UNION ALL`, because the two audit tables have different
 * columns and drizzle types each result on its own. Both are read by `order_id`, which is
 * why `order_items_audit` carries it: without that column this would be a join through
 * `order_items`, and a row deleted from `order_items` would have dropped out of the join.
 */
export async function getOrderAudit(orderId: string): Promise<AuditRecord[]> {
  const [orderRows, itemRows] = await Promise.all([
    db
      .select()
      .from(ordersAudit)
      .where(eq(ordersAudit.orderId, orderId))
      .orderBy(ordersAudit.changedAt),
    db
      .select()
      .from(orderItemsAudit)
      .where(eq(orderItemsAudit.orderId, orderId))
      .orderBy(orderItemsAudit.changedAt),
  ]);

  return [
    ...orderRows.map((row) => toAuditRecord(row, 'order', row.orderId)),
    ...itemRows.map((row) => toAuditRecord(row, 'order_item', row.orderItemId)),
  ];
}

type AuditTableRow = {
  orderId: string;
  op: string;
  oldRow: unknown;
  newRow: unknown;
  changedColumns: string[] | null;
  changedAt: Date;
};

function toAuditRecord(
  row: AuditTableRow,
  entity: AuditEntity,
  entityId: string,
): AuditRecord {
  return {
    entity,
    orderId: row.orderId,
    entityId,
    op: row.op as AuditOp,
    oldRow: row.oldRow as AuditRecord['oldRow'],
    newRow: row.newRow as AuditRecord['newRow'],
    changedColumns: row.changedColumns,
    changedAt: row.changedAt,
  };
}
