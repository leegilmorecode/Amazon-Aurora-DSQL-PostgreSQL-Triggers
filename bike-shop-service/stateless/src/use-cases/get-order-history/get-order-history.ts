import { getOrderAudit } from '@adapters/secondary/dsql-adapter';
import { buildOrderHistory, type HistoryEntry } from '@domain/order-history';
import { logger } from '@shared';

export interface OrderHistory {
  orderId: string;
  history: HistoryEntry[];
}

/**
 * Reads back what the triggers recorded, as a from/to timeline.
 *
 * An order with no audit rows at all is an order we have never seen, so this returns an
 * empty history rather than a 404: the first thing the triggers ever write for an order is
 * its create row, in the same transaction that created it.
 */
export async function getOrderHistoryUseCase(
  orderId: string,
): Promise<OrderHistory> {
  const records = await getOrderAudit(orderId);

  const history = buildOrderHistory(records);

  logger.info('order history read', {
    orderId,
    auditRows: records.length,
    entries: history.length,
  });

  return { orderId, history };
}
