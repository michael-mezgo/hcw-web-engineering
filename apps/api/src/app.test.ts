import { randomUUID } from 'node:crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import {
  createMemoryBearRepository,
  createMemoryCommentRepository,
  createMemoryHealthCheck,
} from './repositories/memory.js';
import type { AuthUser } from './schemas/auth.js';
import type { Bear } from './schemas/bear.js';
import type { Comment, CommentPage } from './schemas/comment.js';

const BEARS: Bear[] = [
  {
    id: 'u-arctos',
    name: 'Brown bear',
    binomial: 'U. arctos',
    imageUrl: null,
    range: 'Eurasia and North America',
  },
  {
    id: 'u-maritimus',
    name: 'Polar bear',
    binomial: 'U. maritimus',
    imageUrl: null,
    range: 'Arctic',
  },
];

let app: FastifyInstance;

// No database: the app gets the in-memory repositories.
beforeEach(async () => {
  const accounts = new Map<string, AuthUser & { passwordHash: string }>();
  const sessions = new Map<string, string>();

  app = await buildApp(
    loadConfig({
      DATABASE_URL: 'postgres://unused/unused',
      SESSION_SECRET: 'test'.repeat(8),
    }),
    {
      bears: createMemoryBearRepository(BEARS),
      comments: createMemoryCommentRepository(),
      health: createMemoryHealthCheck(),
      users: {
        findByEmail: async (email) => accounts.get(email),
        createSession: async (tokenHash, userId) => {
          sessions.set(tokenHash, userId);
        },
        findSessionUser: async (tokenHash) =>
          [...accounts.values()].find(
            ({ id }) => id === sessions.get(tokenHash)
          ),
        deleteSession: async (tokenHash) => {
          sessions.delete(tokenHash);
        },
        create: async (email, passwordHash) => {
          if (accounts.has(email)) {
            return false;
          }
          accounts.set(email, {
            id: randomUUID(),
            email,
            role: 'user',
            passwordHash,
          });
          return true;
        },
      },
    }
  );
});

afterEach(async () => {
  await app.close();
});

let authorCookie: string;

const postComment = async (
  bearId: string,
  payload: object
): Promise<LightMyRequestResponse> =>
  await app.inject({
    method: 'POST',
    url: `/api/bears/${bearId}/comments`,
    payload,
    headers: { cookie: authorCookie },
  });

describe('bears', () => {
  it('lists the bears', async () => {
    const res = await app.inject({ url: '/api/bears' });

    expect(res.statusCode).toBe(200);
    expect(res.json<Bear[]>().map((bear) => bear.id)).toEqual([
      'u-arctos',
      'u-maritimus',
    ]);
  });

  it('filters the bears by name with ?q=', async () => {
    const res = await app.inject({ url: '/api/bears?q=polar' });

    expect(res.json<Bear[]>().map((bear) => bear.id)).toEqual(['u-maritimus']);
  });

  it('answers 404 for an unknown bear', async () => {
    const res = await app.inject({ url: '/api/bears/not-available' });

    expect(res.statusCode).toBe(404);
  });
});

describe('comments', () => {
  beforeEach(async () => {
    const payload = { email: 'bob@example.com', password: 'test-password' };
    const registered = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload,
    });
    expect(registered.statusCode).toBe(201);

    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload,
    });
    expect(login.statusCode).toBe(200);
    authorCookie = login.cookies
      .map(({ name, value }) => `${name}=${value}`)
      .join('; ');
  });

  it('streams comment changes per bear and replays missed events in order', async () => {
    const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
    const streamUrl = `${baseUrl}/api/bears/u-arctos/comments/stream`;
    const signal = AbortSignal.timeout(4000);

    const connect = async (
      lastEventId?: string
    ): Promise<{
      close: () => Promise<void>;
      read: () => Promise<string>;
    }> => {
      const response = await fetch(streamUrl, {
        headers: {
          Connection: 'close',
          ...(lastEventId === undefined
            ? {}
            : { 'Last-Event-ID': lastEventId }),
        },
        signal,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain(
        'text/event-stream'
      );
      expect(response.headers.get('x-accel-buffering')).toBe('no');
      if (response.body === null) throw new Error('Missing stream body');
      const reader = response.body
        .pipeThrough(new TextDecoderStream())
        .getReader();
      let buffer = '';

      return {
        close: async () => {
          await reader.cancel();
        },
        read: async () => {
          while (!buffer.includes('\n\n')) {
            const { value, done } = await reader.read();
            if (done) throw new Error('Comment stream ended');
            buffer += value;
          }
          const end = buffer.indexOf('\n\n');
          const message = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          return message;
        },
      };
    };

    const live = await connect();
    expect(await live.read()).toContain('event: comments.reset');
    await postComment('u-maritimus', { author: 'Bob', text: 'Other bear' });
    const first = (
      await postComment('u-arctos', { author: 'Bob', text: 'First' })
    ).json<Comment>();
    const created = await live.read();
    expect(created).toContain('event: comment.created');
    expect(created).toContain(first.id);
    const lastEventId = /^id: (.+)$/m.exec(created)?.[1];
    expect(lastEventId).toBeDefined();
    await live.close();

    const second = (
      await postComment('u-arctos', { author: 'Bob', text: 'Second' })
    ).json<Comment>();
    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/comments/${first.id}`,
      headers: { cookie: authorCookie },
    });
    expect(deleted.statusCode).toBe(204);

    const resumed = await connect(lastEventId);
    expect(await resumed.read()).toBe(': connected');
    const replayed = await resumed.read();
    expect(replayed).toContain('event: comment.created');
    expect(replayed).toContain(second.id);
    expect(await resumed.read()).toContain(
      `event: comment.deleted\ndata: {"commentId":"${first.id}"}`
    );
    await resumed.close();

    const restarted = await connect(`${randomUUID()}:3`);
    expect(await restarted.read()).toContain('event: comments.reset');
    // The test teardown closes Fastify while this stream is open.
  });

  it('creates a comment (201) and lists it for its bear only', async () => {
    const created = await postComment('u-arctos', {
      author: 'Bob',
      text: 'Hi',
    });
    const comment = created.json<Comment>();

    expect(created.statusCode).toBe(201);
    expect(created.headers.location).toBe(`/api/comments/${comment.id}`);

    const own = await app.inject({ url: '/api/bears/u-arctos/comments' });
    const other = await app.inject({ url: '/api/bears/u-maritimus/comments' });

    expect(own.json<CommentPage>()).toEqual({
      items: [comment],
      nextCursor: null,
    });
    expect(other.json<CommentPage>().items).toEqual([]);
  });

  it('pages through the comments with a cursor', async () => {
    for (const text of ['1', '2', '3']) {
      await postComment('u-arctos', { author: 'Bob', text });
    }

    const first = (
      await app.inject({ url: '/api/bears/u-arctos/comments?limit=2' })
    ).json<CommentPage>();
    const second = (
      await app.inject({
        url: `/api/bears/u-arctos/comments?limit=2&cursor=${first.nextCursor}`,
      })
    ).json<CommentPage>();

    // Same-millisecond comments are ordered by id, so only check the pages.
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).not.toBeNull();
    expect(second.items).toHaveLength(1);
    expect(
      new Set([...first.items, ...second.items].map((c) => c.text))
    ).toEqual(new Set(['1', '2', '3']));
    expect(second.nextCursor).toBeNull();
  });

  it('rejects an invalid cursor with 400', async () => {
    const res = await app.inject({
      url: '/api/bears/u-arctos/comments?cursor=broken',
    });

    expect(res.statusCode).toBe(400);
  });

  it('rejects an invalid body with 400', async () => {
    const res = await postComment('u-arctos', { author: '', text: '' });

    expect(res.statusCode).toBe(400);
  });

  it('answers 404 when the bear does not exist', async () => {
    const res = await postComment('gibt-es-nicht', {
      author: 'Bob',
      text: 'Hi',
    });

    expect(res.statusCode).toBe(404);
  });

  it('deletes a comment (204), the second delete is 404', async () => {
    const { id } = (
      await postComment('u-arctos', { author: 'Bob', text: 'Hi' })
    ).json<Comment>();

    const first = await app.inject({
      method: 'DELETE',
      url: `/api/comments/${id}`,
      headers: { cookie: authorCookie },
    });
    const second = await app.inject({
      method: 'DELETE',
      url: `/api/comments/${id}`,
      headers: { cookie: authorCookie },
    });

    expect(first.statusCode).toBe(204);
    expect(second.statusCode).toBe(404);
  });
});

describe('health', () => {
  it('is ready when the health check succeeds', async () => {
    const res = await app.inject({ url: '/health/ready' });

    expect(res.statusCode).toBe(200);
  });
});
