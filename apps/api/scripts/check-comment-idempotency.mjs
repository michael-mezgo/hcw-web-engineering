import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';

import { createDatabase, createPool } from '../dist/db.js';
import {
  MODERATE_COMMENT_JOB,
  moderateComment,
} from '../dist/services/jobs.js';

const baseUrl = process.argv[2] ?? 'http://localhost:3000';
const bearId = process.argv[3] ?? 'ursus-arctos';
const key = randomUUID();
const credentials = { email: `idempotency-${key}@example.com`, password: key };

async function post(path, body, headers = {}) {
  return await fetch(new URL(path, baseUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
}

async function waitForModeration(pool, commentId) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const { rows } = await pool.query(
      "SELECT status, payload FROM jobs WHERE type = $1 AND payload->>'commentId' = $2",
      [MODERATE_COMMENT_JOB, commentId]
    );
    assert.equal(rows.length, 1, 'Expected one moderation job');
    const [job] = rows;
    if (job.status === 'done') return job.payload;
    assert.notEqual(job.status, 'dead', 'Moderation job failed');
    await setTimeout(100);
  }
  throw new Error('Moderation job did not finish. Is the worker running?');
}

assert.ok(process.env.DATABASE_URL, 'Set DATABASE_URL to the API database');
const pool = createPool(process.env.DATABASE_URL, 1, console.error);

try {
  const registration = await post('/api/auth/register', credentials);
  assert.equal(registration.status, 201, 'Could not register the script user');

  const login = await post('/api/auth/login', credentials);
  assert.equal(login.status, 200, 'Could not log in the script user');
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie, 'Login did not return a session cookie');
  const { id: userId } = await login.json();

  const responses = await Promise.all(
    Array.from({ length: 20 }, async () => {
      const response = await post(
        `/api/bears/${encodeURIComponent(bearId)}/comments`,
        { author: 'Idempotency check', text: `spam ${key}` },
        { Cookie: cookie, 'Idempotency-Key': key }
      );
      return {
        status: response.status,
        location: response.headers.get('location'),
        body: await response.text(),
      };
    })
  );

  const [first, ...replays] = responses;
  assert.equal(first.status, 201, 'Expected HTTP 201');
  for (const replay of replays) assert.deepEqual(replay, first);
  const { id: commentId } = JSON.parse(first.body);
  assert.equal(first.location, `/api/comments/${commentId}`);

  const query = 'SELECT * FROM comments WHERE author_id = $1';
  const { rows } = await pool.query(query, [userId]);
  assert.equal(rows.length, 1, 'Expected exactly one comment');
  assert.equal(rows[0].id, commentId);
  console.log('20 identical 201 responses, exactly one comment.');

  const payload = await waitForModeration(pool, commentId);
  const before = await pool.query(query, [userId]);
  assert.ok(before.rows[0].hidden_at, 'Moderation did not hide the comment');
  await moderateComment(createDatabase(pool), payload);
  const after = await pool.query(query, [userId]);
  assert.deepEqual(after.rows, before.rows);
  console.log(
    'Re-running the completed moderation job left the comment unchanged.'
  );
} finally {
  await pool.end();
}
