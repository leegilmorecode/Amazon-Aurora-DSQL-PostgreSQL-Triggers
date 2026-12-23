/**
 * Turns audit rows into a timeline a frontend can render.
 *
 * The triggers store the whole row twice, as `old_row` and `new_row`, which is deliberate:
 * a jsonb document survives a column being added or renamed, where a column per audited
 * field would not. The cost is that the "what actually changed" view has to be worked out
 * on the way back out, which is what this file does.
 *
 * It is pure, so it is the one part of the audit trail we can unit test without a cluster.
 */

// the op codes the trigger writes, which are the same ones a cdc record uses
export const auditOps = ['c', 'u', 'd'] as const;

export type AuditOp = (typeof auditOps)[number];

export const auditEntities = ['order', 'order_item'] as const;

export type AuditEntity = (typeof auditEntities)[number];

export type AuditRow = Record<string, unknown>;

export interface AuditRecord {
  entity: AuditEntity;
  // the order the change belongs to, on both entities, so one timeline covers both
  orderId: string;
  // the row that changed: the order id, or the order item id
  entityId: string;
  op: AuditOp;
  oldRow: AuditRow | null;
  newRow: AuditRow | null;
  // the columns the trigger found to differ, on an update
  changedColumns: string[] | null;
  changedAt: Date;
}

export interface FieldChange {
  column: string;
  from: unknown;
  to: unknown;
}

export interface HistoryEntry {
  at: string;
  entity: AuditEntity;
  entityId: string;
  op: AuditOp;
  changes: FieldChange[];
}

// columns nobody reading a history wants to see move
const noisyColumns = new Set(['created_at']);

/**
 * The changes a single audit row represents, oldest value first.
 *
 * On an update we trust the trigger's `changed_columns`, which was worked out inside the
 * statement with `IS DISTINCT FROM`, rather than diffing the two documents again here. If
 * it is missing (an older row, or a trigger that didn't set it) we fall back to comparing
 * the documents, so the endpoint degrades rather than returning nothing.
 */
export function getFieldChanges({
  op,
  oldRow,
  newRow,
  changedColumns,
}: Pick<
  AuditRecord,
  'op' | 'oldRow' | 'newRow' | 'changedColumns'
>): FieldChange[] {
  if (op === 'c') {
    return toChanges(Object.keys(newRow ?? {}), null, newRow);
  }

  if (op === 'd') {
    return toChanges(Object.keys(oldRow ?? {}), oldRow, null);
  }

  const columns = changedColumns ?? diffColumns(oldRow ?? {}, newRow ?? {});

  return toChanges(columns, oldRow, newRow);
}

/**
 * The whole order's history, oldest first: its own changes and its items' changes in one
 * list. `changed_at` defaults to now(), which is the transaction's start time, so two
 * changes made in one transaction sort together and the entity and row id tell them apart.
 */
export function buildOrderHistory(records: AuditRecord[]): HistoryEntry[] {
  return [...records]
    .sort(byChangedAtThenEntity)
    .map(({ entity, entityId, op, changedAt, ...rest }) => ({
      at: changedAt.toISOString(),
      entity,
      entityId,
      op,
      changes: getFieldChanges({ op, ...rest }),
    }));
}

function byChangedAtThenEntity(a: AuditRecord, b: AuditRecord): number {
  const byTime = a.changedAt.getTime() - b.changedAt.getTime();
  if (byTime !== 0) return byTime;

  // the order's own change reads first when it shares a commit with its items
  const byEntity = a.entity.localeCompare(b.entity);
  if (byEntity !== 0) return byEntity;

  return a.entityId.localeCompare(b.entityId);
}

function toChanges(
  columns: string[],
  oldRow: AuditRow | null,
  newRow: AuditRow | null,
): FieldChange[] {
  return columns
    .filter((column) => !noisyColumns.has(column))
    .sort()
    .map((column) => ({
      column,
      from: oldRow?.[column] ?? null,
      to: newRow?.[column] ?? null,
    }));
}

function diffColumns(oldRow: AuditRow, newRow: AuditRow): string[] {
  const columns = new Set([...Object.keys(oldRow), ...Object.keys(newRow)]);

  return [...columns].filter(
    (column) =>
      JSON.stringify(oldRow[column]) !== JSON.stringify(newRow[column]),
  );
}
