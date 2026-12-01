import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';

import type { Database } from '../db.js';
import { comments, jobs } from '../schema.js';
import { CommentId } from '../schemas/comment.js';

export const MODERATE_COMMENT_JOB = 'moderate-comment';
const ModerationPayload = z.object({ commentId: CommentId });
const BLOCKED_WORDS = /\b(spam|scam)\b/i;
const MAX_ATTEMPTS = 3;

interface ClaimedJob extends Record<string, unknown> {
  id: string;
  type: string;
  payload: unknown;
  attempts: number;
  lease: string;
}

export async function moderateComment(
  db: Pick<Database, 'select' | 'update'>,
  payload: unknown
): Promise<void> {
  const { commentId } = ModerationPayload.parse(payload);
  const [comment] = await db
    .select({ text: comments.text })
    .from(comments)
    .where(eq(comments.id, commentId));
  if (comment === undefined || !BLOCKED_WORDS.test(comment.text)) return;

  // Only the first moderation can set the timestamp, even with concurrent runs.
  await db
    .update(comments)
    .set({ hiddenAt: sql`now()` })
    .where(and(eq(comments.id, commentId), isNull(comments.hiddenAt)));
}

export async function processNextJob(db: Database): Promise<boolean> {
  const { rows } = await db.execute<ClaimedJob>(sql`
    WITH next_job AS (
      SELECT id
      FROM jobs
      WHERE (status = 'pending' AND run_at <= now())
         OR (status = 'running' AND locked_at <= now() - interval '30 seconds')
      ORDER BY run_at, id
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    UPDATE jobs
    SET status = 'running', locked_at = clock_timestamp()
    FROM next_job
    WHERE jobs.id = next_job.id
    RETURNING jobs.id, type, payload, attempts, locked_at::text AS lease
  `);
  const [job] = rows;
  if (job === undefined) return false;

  await db.transaction(async (tx) => {
    // Keep ownership during the handler, even if it runs past the lease.
    const [owned] = await tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          eq(jobs.id, job.id),
          eq(jobs.status, 'running'),
          sql`${jobs.lockedAt} = ${job.lease}::timestamptz`
        )
      )
      .for('update');
    if (owned === undefined) return;

    try {
      // A savepoint rolls back failed handler writes before recording the retry.
      await tx.transaction(async (handlerTx) => {
        if (job.type !== MODERATE_COMMENT_JOB) {
          throw new Error(`Unknown job type: ${job.type}`);
        }

        await moderateComment(handlerTx, job.payload);
      });
    } catch (error) {
      const attempts = job.attempts + 1;
      const dead = attempts >= MAX_ATTEMPTS;
      await tx
        .update(jobs)
        .set({
          status: dead ? 'dead' : 'pending',
          attempts,
          runAt: dead
            ? undefined
            : sql`now() + ${2 ** (attempts - 1)}::integer * interval '1 second'`,
          lockedAt: null,
          lastError: error instanceof Error ? error.message : String(error),
        })
        .where(eq(jobs.id, job.id));
      return;
    }

    await tx
      .update(jobs)
      .set({ status: 'done', lockedAt: null, lastError: null })
      .where(eq(jobs.id, job.id));
  });

  return true;
}
