import {
  and,
  asc,
  eq,
  getTableColumns,
  gt,
  ilike,
  isNull,
  sql,
} from 'drizzle-orm';

import type { Database } from '../db.js';
import {
  bears,
  commentRequests,
  comments,
  jobs,
  sessions,
  users,
} from '../schema.js';
import { type Comment, toCommentPage } from '../schemas/comment.js';
import {
  createdCommentResponse,
  replayComment,
} from '../services/comment-idempotency.js';
import { MODERATE_COMMENT_JOB } from '../services/jobs.js';
import type {
  BearRepository,
  CommentRepository,
  CommentRequest,
  CreatedCommentResponse,
  HealthCheck,
  UserRepository,
} from './types.js';

// All columns from the schema except fetchedAt (internal, not part of the API).
const { fetchedAt: _fetchedAt, ...bearColumns } = getTableColumns(bears);

export const createDrizzleBearRepository = (db: Database): BearRepository => ({
  list: async (q) =>
    await db
      .select(bearColumns)
      .from(bears)
      .where(q !== undefined ? ilike(bears.name, `%${q}%`) : undefined)
      .orderBy(asc(bears.name)),

  findById: async (id) => {
    const [bear] = await db
      .select(bearColumns)
      .from(bears)
      .where(eq(bears.id, id));

    return bear;
  },
});

// The API sends createdAt as ISO string, the database gives a Date.
const toComment = (row: typeof comments.$inferSelect): Comment => ({
  ...row,
  createdAt: row.createdAt.toISOString(),
  hiddenAt: row.hiddenAt?.toISOString() ?? null,
});

async function findCommentReplay(
  db: Pick<Database, 'select'>,
  userId: string,
  { key, fingerprint }: CommentRequest
): Promise<CreatedCommentResponse | undefined> {
  const [stored] = await db
    .select()
    .from(commentRequests)
    .where(
      and(eq(commentRequests.userId, userId), eq(commentRequests.key, key))
    );

  return replayComment(stored, fingerprint);
}

export const createDrizzleCommentRepository = (
  db: Database
): CommentRepository => ({
  listByBear: async (bearId, { limit, after }) => {
    const rows = await db
      .select()
      .from(comments)
      .where(
        and(
          eq(comments.bearId, bearId),
          isNull(comments.hiddenAt),
          after !== undefined
            ? sql`(${comments.createdAt}, ${comments.id}) > (${after.createdAt}::timestamptz, ${after.id}::uuid)`
            : undefined
        )
      )
      .orderBy(asc(comments.createdAt), asc(comments.id))
      .limit(limit + 1);

    return toCommentPage(rows.map(toComment), limit);
  },

  findReplay: async (authorId, request) =>
    await findCommentReplay(db, authorId, request),

  create: async (bearId, input, authorId, request) =>
    await db.transaction(async (tx) => {
      if (request !== undefined) {
        // Serialize this user and key until the comment and response commit.
        const scope = JSON.stringify([authorId, request.key]);
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${scope}, 0))`
        );
        const response = await findCommentReplay(tx, authorId, request);
        if (response !== undefined) return { response, created: false };
      }

      const [row] = await tx
        .insert(comments)
        .values({ bearId, ...input, authorId })
        .returning();

      await tx.insert(jobs).values({
        type: MODERATE_COMMENT_JOB,
        payload: { commentId: row.id },
      });

      const response = createdCommentResponse(toComment(row));
      if (request !== undefined) {
        await tx.insert(commentRequests).values({
          userId: authorId,
          ...request,
          response,
        });
      }

      return { response, created: true };
    }),

  findById: async (id) => {
    const [row] = await db.select().from(comments).where(eq(comments.id, id));

    return row === undefined ? undefined : toComment(row);
  },

  saveReports: async (id, { reportCount, hiddenAt }) => {
    const [row] = await db
      .update(comments)
      .set({
        reportCount,
        hiddenAt: hiddenAt === null ? null : new Date(hiddenAt),
      })
      .where(eq(comments.id, id))
      .returning();

    return row === undefined ? undefined : toComment(row);
  },

  addReport: async (id, hideAt) => {
    // The database counts, not TypeScript: the row is locked during the UPDATE,
    // so concurrent reports wait for each other and none is lost.
    const [row] = await db
      .update(comments)
      .set({
        reportCount: sql`${comments.reportCount} + 1`,
        hiddenAt: sql`CASE WHEN ${comments.reportCount} + 1 >= ${hideAt}
          THEN coalesce(${comments.hiddenAt}, now())
          ELSE ${comments.hiddenAt} END`,
      })
      .where(eq(comments.id, id))
      .returning();

    return row === undefined ? undefined : toComment(row);
  },

  delete: async (id) => {
    const deleted = await db
      .delete(comments)
      .where(eq(comments.id, id))
      .returning({ id: comments.id });

    return deleted.length > 0;
  },
});

export const createDrizzleUserRepository = (db: Database): UserRepository => ({
  create: async (email, passwordHash) => {
    const rows = await db
      .insert(users)
      .values({ email, passwordHash })
      .onConflictDoNothing({ target: users.email })
      .returning({ id: users.id });

    return rows.length > 0;
  },

  findByEmail: async (email) => {
    const [user] = await db.select().from(users).where(eq(users.email, email));
    return user;
  },

  createSession: async (tokenHash, userId, expiresAt) => {
    await db.insert(sessions).values({ tokenHash, userId, expiresAt });
  },

  findSessionUser: async (tokenHash) => {
    const [user] = await db
      .select({ id: users.id, email: users.email, role: users.role })
      .from(sessions)
      .innerJoin(users, eq(sessions.userId, users.id))
      .where(
        and(
          eq(sessions.tokenHash, tokenHash),
          gt(sessions.expiresAt, new Date())
        )
      );
    return user;
  },

  deleteSession: async (tokenHash) => {
    await db.delete(sessions).where(eq(sessions.tokenHash, tokenHash));
  },
});

export const createDrizzleHealthCheck = (db: Database): HealthCheck => ({
  ping: async () => {
    await db.execute(sql`SELECT 1`);
  },
});
