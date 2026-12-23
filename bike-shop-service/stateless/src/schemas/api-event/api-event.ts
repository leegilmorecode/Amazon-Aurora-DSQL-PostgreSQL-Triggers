import { z } from 'zod';

// api gateway gives us the request body as a json string
const parseJsonString = (value: unknown, ctx: z.RefinementCtx): unknown => {
  try {
    return JSON.parse(String(value ?? ''));
  } catch {
    ctx.addIssue({
      code: 'custom',
      message: 'Request body must be valid JSON',
    });
    return z.NEVER;
  }
};

/**
 * The api gateway proxy event, with the json body parsed and validated against a schema
 */
export const apiEventSchema = <T extends z.ZodType>(bodySchema: T) =>
  z.object({
    body: z.preprocess(parseJsonString, bodySchema),
  });

/**
 * The api gateway proxy event with its path parameters validated, for a request which has
 * no body (i.e. GET /orders/{orderId}/history)
 */
export const apiPathEventSchema = <P extends z.ZodType>(pathSchema: P) =>
  z.object({
    pathParameters: pathSchema,
  });

/**
 * The api gateway proxy event with both its json body and its path parameters validated
 * (i.e. PATCH /orders/{orderId})
 */
export const apiBodyAndPathEventSchema = <
  T extends z.ZodType,
  P extends z.ZodType,
>(
  bodySchema: T,
  pathSchema: P,
) =>
  z.object({
    body: z.preprocess(parseJsonString, bodySchema),
    pathParameters: pathSchema,
  });
