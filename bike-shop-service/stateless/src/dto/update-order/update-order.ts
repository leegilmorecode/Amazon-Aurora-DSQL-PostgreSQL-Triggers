import type { orderPathSchema, updateOrderSchema } from '@schemas/update-order';
import type { z } from 'zod';

export type UpdateOrder = z.infer<typeof updateOrderSchema>;

export type OrderPath = z.infer<typeof orderPathSchema>;
