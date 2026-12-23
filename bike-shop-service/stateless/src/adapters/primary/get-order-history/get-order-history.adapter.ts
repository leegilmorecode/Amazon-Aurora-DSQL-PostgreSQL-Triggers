import { injectLambdaContext } from '@aws-lambda-powertools/logger/middleware';
import { MetricUnit, Metrics } from '@aws-lambda-powertools/metrics';
import { logMetrics } from '@aws-lambda-powertools/metrics/middleware';
import { Tracer } from '@aws-lambda-powertools/tracer';
import { captureLambdaHandler } from '@aws-lambda-powertools/tracer/middleware';
import middy from '@middy/core';
import httpErrorHandler from '@middy/http-error-handler';
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';

import { apiPathEventSchema } from '@schemas/api-event';
import { orderPathSchema } from '@schemas/update-order';
import { apiErrorHandler, getHeaders, logger, validate } from '@shared';
import { getOrderHistoryUseCase } from '@use-cases/get-order-history';

const tracer = new Tracer({});
const metrics = new Metrics({});
// note the logger is a singleton so we import it from @shared

const getOrderHistoryEventSchema = apiPathEventSchema(orderPathSchema);

// GET /orders/{orderId}/history: the from/to timeline support asks for, built from the
// rows the triggers wrote. this function only ever reads
export const getOrderHistoryAdapter = async (
  event: APIGatewayProxyEvent,
): Promise<APIGatewayProxyResult> => {
  try {
    const {
      pathParameters: { orderId },
    } = validate(getOrderHistoryEventSchema, event);

    logger.appendKeys({ orderId });

    const result = await getOrderHistoryUseCase(orderId);

    tracer.putAnnotation('SuccessfulGetOrderHistory', true);
    metrics.addMetric('SuccessfulGetOrderHistory', MetricUnit.Count, 1);

    return {
      statusCode: 200,
      headers: getHeaders(),
      body: JSON.stringify(result),
    };
  } catch (error) {
    tracer.putAnnotation('SuccessfulGetOrderHistory', false);
    metrics.addMetric('GetOrderHistoryError', MetricUnit.Count, 1);

    return apiErrorHandler(error);
  }
};

export const handler = middy(getOrderHistoryAdapter)
  .use(injectLambdaContext(logger, { resetKeys: true }))
  .use(captureLambdaHandler(tracer))
  .use(logMetrics(metrics))
  .use(
    httpErrorHandler({
      logger: (error) => logger.error('unhandled error', error),
    }),
  );
