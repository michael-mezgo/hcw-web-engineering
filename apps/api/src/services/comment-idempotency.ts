import { createHash } from 'node:crypto';

import { HttpError } from '../errors.js';
import type { CreatedCommentResponse } from '../repositories/types.js';
import type { Comment } from '../schemas/comment.js';

export function commentFingerprint(bearId: string, body: unknown): string {
  const json = JSON.stringify([bearId, body], (_key, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return value;
    }

    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, (value as Record<string, unknown>)[key]])
    );
  });
  return createHash('sha256').update(json).digest('hex');
}

export function createdCommentResponse(
  comment: Comment
): CreatedCommentResponse {
  return {
    status: 201,
    location: `/api/comments/${comment.id}`,
    body: comment,
  };
}

export function replayComment(
  stored: { fingerprint: string; response: CreatedCommentResponse } | undefined,
  fingerprint: string
): CreatedCommentResponse | undefined {
  if (stored === undefined) return undefined;

  if (stored.fingerprint !== fingerprint) {
    throw new HttpError(
      422,
      'Unprocessable Content',
      'This Idempotency-Key was already used for a different request.'
    );
  }

  return stored.response;
}
