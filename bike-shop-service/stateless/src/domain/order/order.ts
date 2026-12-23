export const productCategories = [
  'bike',
  'frame',
  'wheelset',
  'component',
  'accessory',
] as const;

export type ProductCategory = (typeof productCategories)[number];

export const orderStatuses = [
  'PLACED',
  'PACKED',
  'SHIPPED',
  'CANCELLED',
] as const;

export type OrderStatus = (typeof orderStatuses)[number];

/**
 * Which status an order can move to from where. An order is cancellable until it leaves
 * the building, and a shipped order is final.
 *
 * This lives here, in code, rather than in a trigger: it is what the business means by a
 * valid order, and a rule like that belongs somewhere a type checker and a reviewer can
 * see it. The trigger's job is only to record that the change happened.
 */
const allowedTransitions: Record<OrderStatus, readonly OrderStatus[]> = {
  PLACED: ['PACKED', 'CANCELLED'],
  PACKED: ['SHIPPED', 'CANCELLED'],
  SHIPPED: [],
  CANCELLED: [],
};

export function canTransitionTo(from: OrderStatus, to: OrderStatus): boolean {
  return allowedTransitions[from].includes(to);
}

// we ship from the uk
export const homeCountry = 'GB';

// orders of £1,500 or more are collected by a two person courier
export const whiteGloveThresholdPence = 150_000;

export const shippingMethods = [
  'STANDARD',
  'TRACKED',
  'WHITE_GLOVE',
  'INTERNATIONAL_COURIER',
] as const;

export type ShippingMethod = (typeof shippingMethods)[number];

// a built bike or a frame is big and fragile, so it is never sent as a standard parcel
const trackedCategories: readonly ProductCategory[] = ['bike', 'frame'];

interface OrderLine {
  category: ProductCategory;
  quantity: number;
  unitPricePence: number;
}

/**
 * The order total in pence. Prices are integers, so there is no rounding to argue about.
 */
export function getTotalPence(items: OrderLine[]): number {
  return items.reduce(
    (total, { quantity, unitPricePence }) => total + quantity * unitPricePence,
    0,
  );
}

export function getItemCount(items: Pick<OrderLine, 'quantity'>[]): number {
  return items.reduce((count, { quantity }) => count + quantity, 0);
}

/**
 * Decides how the warehouse ships an order.
 */
export function getShippingMethod({
  totalPence,
  shippingCountry,
  items,
}: {
  totalPence: number;
  shippingCountry: string;
  items: Pick<OrderLine, 'category'>[];
}): ShippingMethod {
  if (shippingCountry !== homeCountry) return 'INTERNATIONAL_COURIER';

  if (totalPence >= whiteGloveThresholdPence) return 'WHITE_GLOVE';

  if (items.some(({ category }) => trackedCategories.includes(category))) {
    return 'TRACKED';
  }

  return 'STANDARD';
}
