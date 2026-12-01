import { randomUUID } from 'node:crypto';

import type { Bear } from '../schemas/bear.js';
import { type Comment, toCommentPage } from '../schemas/comment.js';
import {
  createdCommentResponse,
  replayComment,
} from '../services/comment-idempotency.js';
import type {
  BearRepository,
  CommentRepository,
  CreatedCommentResponse,
  HealthCheck,
} from './types.js';

// In-memory implementations (Playground 4), used by the tests.
export const createMemoryBearRepository = (
  initial: Bear[] = []
): BearRepository => {
  const bears = [...initial].sort((a, b) => a.name.localeCompare(b.name));

  return {
    list: async (q) =>
      bears.filter((bear) =>
        bear.name.toLowerCase().includes((q ?? '').toLowerCase())
      ),
    findById: async (id) => bears.find((bear) => bear.id === id),
  };
};

// Same order as the database: created_at, then id.
const key = ({ createdAt, id }: { createdAt: string; id: string }): string =>
  createdAt + id;

export const createMemoryCommentRepository = (): CommentRepository => {
  const comments = new Map<string, Comment>();
  const requests = new Map<
    string,
    { fingerprint: string; response: CreatedCommentResponse }
  >();

  return {
    listByBear: async (bearId, { limit, after }) => {
      const rows = [...comments.values()]
        .filter(
          (comment) => comment.bearId === bearId && comment.hiddenAt === null
        )
        .sort((a, b) => key(a).localeCompare(key(b)))
        .filter((comment) => after === undefined || key(comment) > key(after))
        .slice(0, limit + 1);

      return toCommentPage(rows, limit);
    },

    findReplay: async (authorId, request) =>
      replayComment(
        requests.get(JSON.stringify([authorId, request.key])),
        request.fingerprint
      ),

    create: async (bearId, input, authorId, request) => {
      const scope = JSON.stringify([authorId, request?.key]);
      if (request !== undefined) {
        const response = replayComment(
          requests.get(scope),
          request.fingerprint
        );
        if (response !== undefined) return { response, created: false };
      }

      const comment: Comment = {
        id: randomUUID(),
        bearId,
        ...input,
        authorId,
        createdAt: new Date().toISOString(),
        reportCount: 0,
        hiddenAt: null,
      };

      comments.set(comment.id, comment);
      const response = createdCommentResponse(comment);
      if (request !== undefined) {
        requests.set(scope, {
          fingerprint: request.fingerprint,
          response,
        });
      }

      return { response, created: true };
    },

    findById: async (id) => comments.get(id),

    saveReports: async (id, reports) => {
      const comment = comments.get(id);

      if (comment === undefined) {
        return undefined;
      }

      const updated = { ...comment, ...reports };

      comments.set(id, updated);

      return updated;
    },

    addReport: async (id, hideAt) => {
      const comment = comments.get(id);

      if (comment === undefined) {
        return undefined;
      }

      const reportCount = comment.reportCount + 1;
      const updated = {
        ...comment,
        reportCount,
        hiddenAt:
          reportCount >= hideAt
            ? (comment.hiddenAt ?? new Date().toISOString())
            : comment.hiddenAt,
      };

      comments.set(id, updated);

      return updated;
    },

    delete: async (id) => comments.delete(id),
  };
};

export const createMemoryHealthCheck = (): HealthCheck => ({
  ping: async () => {},
});
