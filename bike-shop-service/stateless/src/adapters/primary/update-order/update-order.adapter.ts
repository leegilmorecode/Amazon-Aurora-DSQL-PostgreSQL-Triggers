import { injectLambdaContext } from '@aws-lambda-powertools/logger/middleware';
import { MetricUnit, Metrics } from '@aws-lambda-powertools/metrics';
import { logMetrics } from '@aws-lambda-powertools/metrics/middleware';
import { Tracer } from '@aws-lambda-powertools/tracer';
import { captureLambdaHandler } from '@aws-lambda-powertools/tracer/middleware';
import middy from '@middy/core';
import httpErrorHandler from '@middy/http-error-handler';
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';

import { apiBodyAndPathEventSchema } from '@schemas/api-event';
import { orderPathSchema, updateOrderSchema } from '@schemas/update-order';
import { apiErrorHandler, getHeaders, logger, validate } from '@shared';
import { updateOrderUseCase } from '@use-cases/update-order';

const tracer = new Tracer({});
const metrics = new Metrics({});
// note the logger is a singleton so we import it from @shared

const updateOrderEventSchema = apiBodyAndPathEventSchema(
  updateOrderSchema,
  orderPathSchema,
);

// PATCH /orders/{orderId}: changes the order's status, its item quantities, or both. the
// audit rows are written by the triggers in the same transaction, so there is nothing to
// do here but the change itself
export const updateOrderAdapter = async (
  event: APIGatewayProxyEvent,
): Promise<APIGatewayProxyResult> => {
  try {
    const {
      body,
      pathParameters: { orderId },
    } = validate(updateOrderEventSchema, event);

    logger.appendKeys({ orderId });

    const result = await updateOrderUseCase(orderId, body);

    tracer.putAnnotation('SuccessfulUpdateOrder', true);
    metrics.addMetric('SuccessfulUpdateOrder', MetricUnit.Count, 1);

    return {
      statusCode: 200,
      headers: getHeaders(),
      body: JSON.stringify(result),
    };
  } catch (error) {
    tracer.putAnnotation('SuccessfulUpdateOrder', false);
    metrics.addMetric('UpdateOrderError', MetricUnit.Count, 1);

    return apiErrorHandler(error);
  }
};

export const handler = middy(updateOrderAdapter)
  .use(injectLambdaContext(logger, { resetKeys: true }))
  .use(captureLambdaHandler(tracer))
  .use(logMetrics(metrics))
  .use(
    httpErrorHandler({
      logger: (error) => logger.error('unhandled error', error),
    }),
  );
