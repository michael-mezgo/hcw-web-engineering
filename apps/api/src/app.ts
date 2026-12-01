import { randomUUID } from 'node:crypto';
import { STATUS_CODES } from 'node:http';

import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';

import type { Config } from './config.js';
import {
  HttpError,
  NotFoundError,
  ServiceUnavailableError,
  ValidationError,
} from './errors.js';
import { registerOpenApi } from './openapi.js';
import { authRoutes } from './routes/auth.js';
import { bearRoutes } from './routes/bears.js';
import type { Repositories } from './repositories/types.js';
import { commentRoutes } from './routes/comments.js';
import type { Bear } from './schemas/bear.js';
import { CommentId } from './schemas/comment.js';
import { Cache } from './services/cache.js';
import { createReportService } from './services/reports.js';
import { parseOrThrow } from './validate.js';

export async function buildApp(
  config: Config,
  repositories: Repositories,
  bearListCache = new Cache<Bear[]>(60_000, 100)
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: true,
    bodyLimit: 16 * 1024,
    requestIdHeader: 'x-request-id',
    genReqId: () => randomUUID(),
  });

  await app.register(helmet);
  await app.register(cors, {
    origin: config.CORS_ORIGINS,
    credentials: true,
    strictPreflight: true,
    methods: ['GET', 'POST', 'DELETE'],
    allowedHeaders: [
      'content-type',
      'x-request-id',
      'last-event-id',
      'idempotency-key',
    ],
    exposedHeaders: ['x-request-id', 'location', 'retry-after'],
    maxAge: 600,
  });

  await registerOpenApi(app, config.APP_VERSION);

  // Every response carries the request id (generated or taken from the request).
  app.addHook('onRequest', async (request, reply) => {
    void reply.header('x-request-id', request.id);
  });

  await app.register(rateLimit, {
    global: false,
    max: config.AUTH_RATE_LIMIT_MAX,
    timeWindow: '1 minute',
    errorResponseBuilder: (_request, context) =>
      new HttpError(429, 'Too Many Requests', `Retry in ${context.after}.`),
  });

  app.setNotFoundHandler(async (request) => {
    throw new NotFoundError(`Route ${request.method} ${request.url}`);
  });

  // The one place that turns any error into RFC 9457 Problem Details.
  app.setErrorHandler((error: FastifyError | HttpError, request, reply) => {
    const status =
      error instanceof HttpError
        ? error.status
        : error.statusCode !== undefined &&
            error.statusCode >= 400 &&
            error.statusCode < 500
          ? error.statusCode
          : 500;

    // The real cause goes to the log (with reqId), never to the client.
    (status >= 500 ? request.log.error : request.log.warn).call(
      request.log,
      { err: error },
      'request failed'
    );

    const detail =
      error instanceof HttpError
        ? error.detail
        : status < 500
          ? error.message
          : 'Internal Server Error';

    return reply
      .code(status)
      .type('application/problem+json')
      .send({
        type: 'about:blank',
        title:
          error instanceof HttpError
            ? error.title
            : (STATUS_CODES[status] ?? 'Error'),
        status,
        detail,
        instance: `urn:request:${request.id}`,
        ...(error instanceof ValidationError && { errors: error.errors }),
      });
  });

  app.get('/health', { schema: { hide: true } }, async () => ({
    status: 'ok',
    version: config.APP_VERSION,
    uptime: Math.round(process.uptime()),
  }));

  app.get('/health/ready', { schema: { hide: true } }, async () => {
    try {
      await repositories.health.ping();
    } catch (err) {
      throw new ServiceUnavailableError(
        `Readiness check failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    return { status: 'ready' };
  });

  await app.register(authRoutes, {
    users: repositories.users,
    secureCookie: config.NODE_ENV === 'production',
    sessionSecret: config.SESSION_SECRET,
  });
  app.get('/metrics', { schema: { hide: true } }, async (_request, reply) => {
    void reply.header('Cache-Control', 'no-store');
    return { bearList: bearListCache.metrics() };
  });

  await app.register(bearRoutes, { bears: repositories.bears, bearListCache });
  const commentStreamShutdown = new AbortController();
  app.addHook('preClose', async () => {
    commentStreamShutdown.abort();
  });
  await app.register(commentRoutes, {
    ...repositories,
    streamShutdown: commentStreamShutdown.signal,
    sessionSecret: config.SESSION_SECRET,
  });

  // Only for demonstrating the 500 path; off unless explicitly enabled.
  if (config.ENABLE_DEBUG_ROUTES === '1') {
    app.get('/api/debug/provoke', { schema: { hide: true } }, async () => {
      throw new Error('Provoked 500 (secret internal detail)');
    });

    // The broken report version, to reproduce the lost update (race:reports).
    app.post<{ Params: { commentId: string } }>(
      '/api/debug/comments/:commentId/report-naive',
      { schema: { hide: true } },
      async (request) =>
        await createReportService(repositories.comments).reportNaive(
          parseOrThrow(CommentId, request.params.commentId, '/commentId')
        )
    );
  }

  return await app;
}
