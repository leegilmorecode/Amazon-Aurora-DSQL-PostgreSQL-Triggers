import { describe, expect, it } from 'vitest';

import {
  type AuditRecord,
  buildOrderHistory,
  getFieldChanges,
} from './order-history';

const orderId = '11111111-1111-4111-8111-111111111111';
const itemId = '22222222-2222-4222-8222-222222222222';

const placed = {
  id: orderId,
  customer_id: 'cus_lee',
  currency: 'GBP',
  total_pence: 252_900,
  shipping_country: 'GB',
  status: 'PLACED',
  updated_by: null,
  created_at: '2026-12-21T10:00:00.000Z',
};

const packed = { ...placed, status: 'PACKED', updated_by: 'packing.sam' };

describe('getFieldChanges', () => {
  it('reads an update from the columns the trigger said changed', () => {
    expect(
      getFieldChanges({
        op: 'u',
        oldRow: placed,
        newRow: packed,
        changedColumns: ['status', 'updated_by'],
      }),
    ).toEqual([
      { column: 'status', from: 'PLACED', to: 'PACKED' },
      { column: 'updated_by', from: null, to: 'packing.sam' },
    ]);
  });

  it('diffs the two documents when the trigger left no column list', () => {
    expect(
      getFieldChanges({
        op: 'u',
        oldRow: placed,
        newRow: packed,
        changedColumns: null,
      }),
    ).toEqual([
      { column: 'status', from: 'PLACED', to: 'PACKED' },
      { column: 'updated_by', from: null, to: 'packing.sam' },
    ]);
  });

  it('reads a create as every column arriving, from null', () => {
    const changes = getFieldChanges({
      op: 'c',
      oldRow: null,
      newRow: placed,
      changedColumns: null,
    });

    expect(changes).toContainEqual({
      column: 'status',
      from: null,
      to: 'PLACED',
    });
    expect(changes.every(({ from }) => from === null)).toBe(true);
  });

  it('reads a delete as every column going, to null', () => {
    const changes = getFieldChanges({
      op: 'd',
      oldRow: placed,
      newRow: null,
      changedColumns: null,
    });

    expect(changes.every(({ to }) => to === null)).toBe(true);
  });

  it('leaves created_at out, as nobody wants to read that it was set', () => {
    const changes = getFieldChanges({
      op: 'c',
      oldRow: null,
      newRow: placed,
      changedColumns: null,
    });

    expect(changes.map(({ column }) => column)).not.toContain('created_at');
  });
});

describe('buildOrderHistory', () => {
  const record = (
    overrides: Partial<AuditRecord> & Pick<AuditRecord, 'changedAt'>,
  ): AuditRecord => ({
    entity: 'order',
    orderId,
    entityId: orderId,
    op: 'u',
    oldRow: placed,
    newRow: packed,
    changedColumns: ['status'],
    ...overrides,
  });

  it('puts the oldest change first, whatever order the rows arrive in', () => {
    const history = buildOrderHistory([
      record({ changedAt: new Date('2026-12-21T12:00:00.000Z') }),
      record({ changedAt: new Date('2026-12-21T10:00:00.000Z'), op: 'c' }),
      record({ changedAt: new Date('2026-12-21T11:00:00.000Z') }),
    ]);

    expect(history.map(({ at }) => at)).toEqual([
      '2026-12-21T10:00:00.000Z',
      '2026-12-21T11:00:00.000Z',
      '2026-12-21T12:00:00.000Z',
    ]);
  });

  it('reads the order and its items as one timeline', () => {
    // an item quantity change and the order total it moved commit together, and now()
    // is the transaction start time, so both audit rows carry the same changed_at
    const sameCommit = new Date('2026-12-21T11:00:00.000Z');

    const history = buildOrderHistory([
      record({
        changedAt: sameCommit,
        entity: 'order_item',
        entityId: itemId,
        oldRow: { id: itemId, order_id: orderId, quantity: 1 },
        newRow: { id: itemId, order_id: orderId, quantity: 2 },
        changedColumns: ['quantity'],
      }),
      record({
        changedAt: sameCommit,
        changedColumns: ['total_pence'],
        oldRow: placed,
        newRow: { ...placed, total_pence: 505_800 },
      }),
    ]);

    expect(history).toEqual([
      {
        at: sameCommit.toISOString(),
        entity: 'order',
        entityId: orderId,
        op: 'u',
        changes: [{ column: 'total_pence', from: 252_900, to: 505_800 }],
      },
      {
        at: sameCommit.toISOString(),
        entity: 'order_item',
        entityId: itemId,
        op: 'u',
        changes: [{ column: 'quantity', from: 1, to: 2 }],
      },
    ]);
  });

  it('is empty for an order nothing has been recorded for', () => {
    expect(buildOrderHistory([])).toEqual([]);
  });
});
