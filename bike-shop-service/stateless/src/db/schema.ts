import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  jsonb,
  pgTable,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

/**
 * The Gilmore Bikes order schema.
 *
 * Every table has a primary key, as cdc consumers can't reliably correlate deletes or
 * out of order changes without one. The keys are uuids defaulted with gen_random_uuid(),
 * which spreads writes across aurora dsql's distributed storage rather than contending
 * on one end of a sequence (as the aws veterinary-app example does).
 */

export const orders = pgTable('orders', {
  id: uuid('id')
    .primaryKey()
    .default(sql`gen_random_uuid()`),
  customerId: varchar('customer_id', { length: 64 }).notNull(),
  currency: varchar('currency', { length: 3 }).notNull(),
  totalPence: integer('total_pence').notNull(),
  shippingCountry: varchar('shipping_country', { length: 2 }).notNull(),
  status: varchar('status', { length: 32 }).notNull(),
  // who last changed the order (support, the customer, a job). the audit trigger copies
  // the whole row, so anything the application writes here is audited for free
  updatedBy: varchar('updated_by', { length: 64 }),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .default(sql`now()`),
});

export const orderItems = pgTable(
  'order_items',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    orderId: uuid('order_id').notNull(),
    sku: varchar('sku', { length: 64 }).notNull(),
    name: varchar('name', { length: 256 }).notNull(),
    category: varchar('category', { length: 32 }).notNull(),
    quantity: integer('quantity').notNull(),
    unitPricePence: integer('unit_price_pence').notNull(),
  },
  (table) => [index('order_items_order_id_idx').on(table.orderId)],
);

/**
 * The transactional outbox: one row per business event, written in the same transaction
 * as the data it describes. The cdc stream carries each new row to kinesis, and the
 * publisher turns it into an eventbridge event.
 *
 * It is insert only. Don't insert and delete a row in the same transaction: cdc publishes
 * only each row's net effect per transaction, so that event would never be streamed.
 */
export const outbox = pgTable(
  'outbox',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    // the eventbridge detail-type (i.e. OrderCreated)
    eventType: varchar('event_type', { length: 64 }).notNull(),
    // the version of the event contract, so consumers can tell shapes apart
    eventVersion: varchar('event_version', { length: 8 }).notNull(),
    // what the event is about (the order id), for consumers which group by aggregate
    aggregateId: uuid('aggregate_id').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
    // the business event itself. cdc serialises json columns as a string of raw json,
    // so the publisher parses it (see the dsql-cdc-record schema)
    payload: jsonb('payload').notNull(),
  },
  (table) => [index('outbox_aggregate_id_idx').on(table.aggregateId)],
);

/**
 * The audit trail for the orders table, written by triggers rather than by us.
 *
 * `old_row` is the row as it was and `new_row` is the row as it is, both captured with
 * to_jsonb() inside the statement that changed it, which is the one thing a cdc record
 * can never give us: cdc carries the full row state *after* each change and the state
 * before an update isn't included.
 *
 * The columns are here so the history endpoint can read them with a typed query. The
 * trigger function and the triggers themselves are hand written sql in the migration,
 * as drizzle-kit has no construct for either.
 */
export const ordersAudit = pgTable(
  'orders_audit',
  {
    auditId: uuid('audit_id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    // the order the change belongs to, which is what the history endpoint reads by
    orderId: uuid('order_id').notNull(),
    // c, u or d, matching the op codes a cdc record uses
    op: varchar('op', { length: 1 }).notNull(),
    // null on an insert
    oldRow: jsonb('old_row'),
    // null on a delete
    newRow: jsonb('new_row'),
    // only the columns which actually differ, worked out in the trigger. it is jsonb and
    // not text[] because aurora dsql supports arrays at query runtime only, and not as a
    // stored column type
    changedColumns: jsonb('changed_columns').$type<string[]>(),
    changedAt: timestamp('changed_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table) => [index('orders_audit_order_id_idx').on(table.orderId)],
);

/**
 * The same trail for order_items, keyed by the order as well as the item.
 *
 * Carrying order_id (and not just order_item_id) is what lets one query build a single
 * timeline across both audit tables: an item change is a change to the order as far as
 * anyone reading the history is concerned. On a delete there is no NEW row to read it
 * from, so the trigger takes it from OLD.
 */
export const orderItemsAudit = pgTable(
  'order_items_audit',
  {
    auditId: uuid('audit_id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    orderId: uuid('order_id').notNull(),
    orderItemId: uuid('order_item_id').notNull(),
    op: varchar('op', { length: 1 }).notNull(),
    oldRow: jsonb('old_row'),
    newRow: jsonb('new_row'),
    changedColumns: jsonb('changed_columns').$type<string[]>(),
    changedAt: timestamp('changed_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table) => [index('order_items_audit_order_id_idx').on(table.orderId)],
);

export const schemaTables = {
  orders,
  orderItems,
  outbox,
  ordersAudit,
  orderItemsAudit,
} as const;

// the names as aurora dsql reports them in a cdc record's source.table
export const outboxTableName = 'outbox';
