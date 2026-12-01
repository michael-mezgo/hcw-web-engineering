import type { FastifyPluginAsync } from 'fastify';

import { HttpError, NotFoundError } from '../errors.js';
import { createCommentBody, refs } from '../openapi.js';
import { BearId } from '../schemas/bear.js';
import {
  type Comment,
  CommentId,
  CommentsQuerySchema,
  CreateCommentSchema,
} from '../schemas/comment.js';
import type {
  BearRepository,
  CommentRepository,
  Repositories,
} from '../repositories/types.js';
import type { AuthUser } from '../schemas/auth.js';
import { commentFingerprint } from '../services/comment-idempotency.js';
import { createCommentEventBus } from '../services/comment-events.js';
import { createReportService } from '../services/reports.js';
import { requireSessionUser } from '../services/session.js';
import { parseOrThrow } from '../validate.js';

async function requireBear(
  bears: BearRepository,
  rawId: string
): Promise<string> {
  const id = parseOrThrow(BearId, rawId, '/id');

  if ((await bears.findById(id)) === undefined) {
    throw new NotFoundError('Bear');
  }

  return id;
}

async function requireDeletePermission(
  comments: CommentRepository,
  commentId: string,
  user: AuthUser
): Promise<Comment> {
  const comment = await comments.findById(commentId);
  if (comment === undefined) {
    throw new NotFoundError('Comment');
  }

  if (user.role !== 'moderator' && comment.authorId !== user.id) {
    throw new HttpError(
      403,
      'Forbidden',
      'You may only delete your own comments.'
    );
  }

  return comment;
}

export const commentRoutes: FastifyPluginAsync<
  Repositories & { sessionSecret: string; streamShutdown: AbortSignal }
> = async (app, { bears, comments, users, sessionSecret, streamShutdown }) => {
  const events = createCommentEventBus();

  app.addHook('onRequest', async (_request, reply) => {
    void reply.header('Cache-Control', 'private, no-store');
  });

  app.get<{ Params: { id: string } }>(
    '/api/bears/:id/comments',
    {
      schema: {
        tags: ['comments'],
        summary:
          'List the comments of a bear (cursor pagination: ?limit, ?cursor)',
        response: {
          200: refs.commentPage,
          400: refs.problem,
          404: refs.problem,
        },
      },
    },
    async (request) => {
      const { limit, cursor } = parseOrThrow(
        CommentsQuerySchema,
        request.query
      );

      return await comments.listByBear(
        await requireBear(bears, request.params.id),
        { limit, after: cursor }
      );
    }
  );

  app.get<{ Params: { id: string } }>(
    '/api/bears/:id/comments/stream',
    {
      exposeHeadRoute: false,
      schema: {
        tags: ['comments'],
        summary: 'Stream changes to the comments of a bear',
        description:
          'Resume with Last-Event-ID. A comments.reset event requests a fresh comment list.',
        response: {
          200: {
            content: { 'text/event-stream': { schema: { type: 'string' } } },
          },
          400: refs.problem,
          404: refs.problem,
        },
      },
    },
    async (request, reply) => {
      const bearId = await requireBear(bears, request.params.id);
      if (streamShutdown.aborted || reply.raw.destroyed) {
        return await reply.code(503).send();
      }

      void reply
        .type('text/event-stream; charset=utf-8')
        .header('Cache-Control', 'private, no-store, no-transform')
        .header('X-Accel-Buffering', 'no')
        .hijack();
      const response = reply.raw;
      for (const [name, value] of Object.entries(reply.getHeaders())) {
        if (value !== undefined) response.setHeader(name, value);
      }
      response.flushHeaders();

      const send = (frame: string): void => {
        // Drop a stalled connection instead of accumulating an unbounded queue.
        if (!response.destroyed && !response.write(frame)) response.destroy();
      };
      const header = request.headers['last-event-id'];
      const unsubscribe = events.subscribe(
        bearId,
        typeof header === 'string' ? header : undefined,
        send
      );
      const heartbeat = setInterval(() => {
        send(': heartbeat\n\n');
      }, 15_000);
      const disconnect = (): void => {
        response.destroy();
      };
      streamShutdown.addEventListener('abort', disconnect, { once: true });
      response.once('close', () => {
        clearInterval(heartbeat);
        unsubscribe();
        streamShutdown.removeEventListener('abort', disconnect);
      });
    }
  );

  app.post<{ Params: { id: string } }>(
    '/api/bears/:id/comments',
    {
      // The handler checks the session before validating the body with Zod.
      attachValidation: true,
      schema: {
        tags: ['comments'],
        summary: 'Create a comment (201 with Location header)',
        headers: {
          type: 'object',
          properties: {
            'idempotency-key': { type: 'string', minLength: 1, maxLength: 255 },
          },
        },
        body: createCommentBody,
        response: {
          201: refs.comment,
          400: refs.problem,
          401: refs.problem,
          404: refs.problem,
          422: refs.problem,
        },
      },
    },
    async (request, reply) => {
      const user = await requireSessionUser(
        users,
        request.headers.cookie,
        sessionSecret
      );
      const bearId = parseOrThrow(BearId, request.params.id, '/id');
      const key = request.headers['idempotency-key'];
      if (
        key !== undefined &&
        (typeof key !== 'string' || key.trim() === '' || key.length > 255)
      ) {
        throw new HttpError(
          400,
          'Bad Request',
          'Idempotency-Key must be a non-empty string of at most 255 characters.'
        );
      }
      const idempotency =
        key === undefined
          ? undefined
          : {
              key,
              fingerprint: commentFingerprint(bearId, request.body),
            };
      let response =
        idempotency === undefined
          ? undefined
          : await comments.findReplay(user.id, idempotency);

      if (response === undefined) {
        const body = parseOrThrow(CreateCommentSchema, request.body);
        const result = await comments.create(
          await requireBear(bears, bearId),
          body,
          user.id,
          idempotency
        );
        response = result.response;
        if (result.created) {
          events.publish(bearId, {
            type: 'comment.created',
            data: response.body,
          });
        }
      }

      return await reply
        .code(response.status)
        .header('Location', response.location)
        .send(response.body);
    }
  );

  const reports = createReportService(comments);

  app.post<{ Params: { commentId: string } }>(
    '/api/comments/:commentId/report',
    {
      schema: {
        tags: ['comments'],
        summary: 'Report a comment (hidden after 3 reports)',
        response: {
          200: refs.comment,
          400: refs.problem,
          404: refs.problem,
        },
      },
    },
    async (request) =>
      await reports.report(
        parseOrThrow(CommentId, request.params.commentId, '/commentId')
      )
  );

  app.delete<{ Params: { commentId: string } }>(
    '/api/comments/:commentId',
    {
      schema: {
        tags: ['comments'],
        summary: 'Delete a comment',
        response: {
          204: { type: 'null' },
          400: refs.problem,
          401: refs.problem,
          403: refs.problem,
          404: refs.problem,
        },
      },
    },
    async (request, reply) => {
      const user = await requireSessionUser(
        users,
        request.headers.cookie,
        sessionSecret
      );
      const commentId = parseOrThrow(
        CommentId,
        request.params.commentId,
        '/commentId'
      );

      const comment = await requireDeletePermission(comments, commentId, user);
      if (!(await comments.delete(commentId))) {
        throw new NotFoundError('Comment');
      }

      events.publish(comment.bearId, {
        type: 'comment.deleted',
        data: { commentId: comment.id },
      });

      return await reply.code(204).send();
    }
  );
};
