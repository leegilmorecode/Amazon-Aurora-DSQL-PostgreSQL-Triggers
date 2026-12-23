/**
 * Plays the part of our customers and our support team: posts a few orders to the api,
 * one which is rejected, then changes two of them so the triggers have something to
 * record, and prints the audit trail back.
 *
 * Creating alone would only ever give us insert rows, which the cdc stream could have told
 * us about too. It's the updates that produce the thing only a trigger can see: the row as
 * it was, next to the row as it is.
 *
 * usage: npm run send     (reads the api url from cdk-outputs.json after a deploy)
 */

import {
  getOrderHistory,
  type HistoryEntry,
  placeOrder,
  updateOrder,
} from './lib/api';
import { sampleOrders } from './lib/sample-orders';
import { getApiUrl } from './lib/sender-config';

const packer = 'packing.sam@gilmore-bikes.test';
const support = 'support.jo@gilmore-bikes.test';

async function main() {
  const apiUrl = getApiUrl();

  console.log(`placing orders at ${apiUrl}/orders\n`);

  const placed: { name: string; orderId: string }[] = [];

  for (const { name, body } of sampleOrders) {
    const { ok, status, body: result } = await placeOrder(apiUrl, body);

    const detail = ok
      ? `order ${result.orderId} · event ${result.eventId}`
      : result.message?.split('\n')[0];

    console.log(`${ok ? '✔' : '✖'} ${status} ${name}\n    ${detail}`);

    if (ok && result.orderId) placed.push({ name, orderId: result.orderId });
  }

  const [enduro, wheelset] = placed;

  if (!enduro || !wheelset) {
    throw new Error('expected at least two orders to be accepted');
  }

  // the warehouse works the first order through to despatch
  console.log(`\nchanging order ${enduro.orderId} (the enduro bike)\n`);

  await change(apiUrl, enduro.orderId, 'packed, ready to go', {
    status: 'PACKED',
    updatedBy: packer,
  });

  await change(apiUrl, enduro.orderId, 'handed to the courier', {
    status: 'SHIPPED',
    updatedBy: packer,
  });

  // the rule lives in the domain, not in a trigger: a shipped order is final
  await change(apiUrl, enduro.orderId, 'cancelled after shipping (rejected)', {
    status: 'CANCELLED',
    updatedBy: support,
  });

  // the second order changes shape before it is cancelled, which is what puts rows in both
  // audit tables. the item ids come from the create rows the triggers already wrote
  console.log(`\nchanging order ${wheelset.orderId} (the wheelset)\n`);

  const itemId = await getFirstItemId(apiUrl, wheelset.orderId);

  await change(apiUrl, wheelset.orderId, 'customer wants a second wheelset', {
    items: [{ id: itemId, quantity: 2 }],
    updatedBy: support,
  });

  await change(apiUrl, wheelset.orderId, 'cancelled before packing', {
    status: 'CANCELLED',
    updatedBy: support,
  });

  await printHistory(apiUrl, enduro.orderId);
  await printHistory(apiUrl, wheelset.orderId);

  console.log(`
every change above committed its audit rows in the same transaction as the change itself,
written by the AFTER triggers on orders and order_items rather than by any of our code. the
order row carries only the state it is in now; the audit rows carry what it was.

the outbox and the cdc pipeline are untouched: the publisher still filters on
source.table = outbox and op = c, so none of these audit rows ever reach it. they are still
captured and still written to kinesis, which you pay for.

try it yourself:

  curl ${apiUrl}/orders/${enduro.orderId}/history | jq`);
}

/**
 * One change, printed with whatever the api made of it. A rejected change is as
 * interesting as an accepted one: nothing was written, so there is no audit row either.
 */
async function change(
  apiUrl: string,
  orderId: string,
  what: string,
  body: Record<string, unknown>,
): Promise<void> {
  const { ok, status, body: result } = await updateOrder(apiUrl, orderId, body);

  const detail = ok
    ? `status ${result.status} · total ${formatPence(result.totalPence)}`
    : result.message?.split('\n')[0];

  console.log(`${ok ? '✔' : '✖'} ${status} ${what}\n    ${detail}`);
}

/**
 * Reads an order's first item id out of its history. The create trigger wrote a row for
 * every item when the order was placed, so the audit trail is itself how we find them.
 */
async function getFirstItemId(
  apiUrl: string,
  orderId: string,
): Promise<string> {
  const { body } = await getOrderHistory(apiUrl, orderId);

  const created = body.history?.find(
    ({ entity, op }) => entity === 'order_item' && op === 'c',
  );

  if (!created) throw new Error(`no audited items for order ${orderId}`);

  return created.entityId;
}

async function printHistory(apiUrl: string, orderId: string): Promise<void> {
  const { body } = await getOrderHistory(apiUrl, orderId);

  console.log(`\naudit trail for order ${orderId}\n`);

  for (const entry of body.history ?? []) {
    console.log(`  ${describe(entry)}`);
  }
}

function describe({ at, entity, op, changes }: HistoryEntry): string {
  const when = at.slice(11, 23);
  const label = `${when}  ${op}  ${entity.padEnd(10)}`;

  if (op !== 'u') return `${label} ${changes.length} columns`;

  const diff = changes
    .map(({ column, from, to }) => `${column}: ${show(from)} -> ${show(to)}`)
    .join(', ');

  return `${label} ${diff}`;
}

const show = (value: unknown): string =>
  value === null ? 'null' : String(value);

const formatPence = (pence?: number): string =>
  pence === undefined ? '-' : `£${(pence / 100).toFixed(2)}`;

main().catch((error) => {
  console.error('\n✖ placing orders failed:', error.message);
  process.exit(1);
});
