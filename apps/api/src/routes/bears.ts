import { createHash } from 'node:crypto';

import type { FastifyPluginAsync } from 'fastify';

import { NotFoundError } from '../errors.js';
import { refs } from '../openapi.js';
import { type Bear, BearId, BearsQuerySchema } from '../schemas/bear.js';
import type { BearRepository } from '../repositories/types.js';
import type { Cache } from '../services/cache.js';
import { parseOrThrow } from '../validate.js';

export const bearRoutes: FastifyPluginAsync<{
  bears: BearRepository;
  bearListCache: Cache<Bear[]>;
}> = async (app, { bears, bearListCache }) => {
  app.addHook('onSend', async (request, reply, payload) => {
    if (reply.statusCode !== 200 || typeof payload !== 'string') {
      return payload;
    }

    const tag = `"${createHash('sha256').update(payload).digest('hex')}"`;
    void reply
      .header('Cache-Control', 'public, max-age=60, stale-while-revalidate=300')
      .header('ETag', `W/${tag}`);

    const condition = request.headers['if-none-match']?.trim();
    // Compare quoted tags so the weak W/ prefix does not affect matching.
    const tags: string[] = condition?.match(/"[^"]*"/g) ?? [];
    if (condition === '*' || tags.includes(tag)) {
      void reply.code(304);
      return null;
    }

    return payload;
  });

  app.get(
    '/api/bears',
    {
      schema: {
        tags: ['bears'],
        summary: 'List all bears, optionally filtered by name (?q=)',
        response: {
          200: { type: 'array', items: refs.bear },
          304: { type: 'null', description: 'Not Modified' },
          400: refs.problem,
        },
      },
    },
    async (request) => {
      const { q } = parseOrThrow(BearsQuerySchema, request.query);
      return await bearListCache.get(
        JSON.stringify(q ?? null),
        async () => await bears.list(q)
      );
    }
  );

  app.get<{ Params: { id: string } }>(
    '/api/bears/:id',
    {
      schema: {
        tags: ['bears'],
        summary: 'Get one bear by its slug',
        response: {
          200: refs.bear,
          304: { type: 'null', description: 'Not Modified' },
          400: refs.problem,
          404: refs.problem,
        },
      },
    },
    async (request) => {
      const id = parseOrThrow(BearId, request.params.id, '/id');
      const bear = await bears.findById(id);

      if (bear === undefined) {
        throw new NotFoundError('Bear');
      }

      return bear;
    }
  );
};
