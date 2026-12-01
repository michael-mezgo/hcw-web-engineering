import { API_BASE_URL, checkResponseOk } from '../../api-error';
import type { Comment, CommentPage } from './types';

const commentsUrl = (bearId: string): string =>
  `${API_BASE_URL}/api/bears/${encodeURIComponent(bearId)}/comments`;

export function subscribeToCommentChanges(
  bearId: string,
  handlers: {
    created: (comment: Comment) => void;
    deleted: (commentId: string) => void;
    reset: (serverTime: string) => void;
  }
): () => void {
  const url = `${commentsUrl(bearId)}/stream`;
  let source: EventSource;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retryDelay = 1000;

  function connect(): void {
    const connection = new EventSource(url);
    source = connection;
    connection.addEventListener(
      'comment.created',
      (event: MessageEvent<string>) => {
        handlers.created(JSON.parse(event.data) as Comment);
      }
    );
    connection.addEventListener(
      'comment.deleted',
      (event: MessageEvent<string>) => {
        handlers.deleted(
          (JSON.parse(event.data) as { commentId: string }).commentId
        );
      }
    );
    connection.addEventListener(
      'comments.reset',
      (event: MessageEvent<string>) => {
        handlers.reset(JSON.parse(event.data) as string);
      }
    );
    connection.onopen = () => {
      retryDelay = 1000;
    };
    connection.onerror = () => {
      // EventSource retries interrupted connections itself. A proxy error such
      // as 502 can close it permanently while the API is starting up.
      if (connection.readyState === EventSource.CLOSED) {
        retry = setTimeout(connect, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 10_000);
      }
    };
  }

  connect();
  return () => {
    clearTimeout(retry);
    source.close();
  };
}
export async function loadComments(
  bearId: string,
  signal: AbortSignal,
  cursor: string | null = null
): Promise<CommentPage> {
  const query = cursor === null ? '' : `?cursor=${encodeURIComponent(cursor)}`;
  const response = await fetch(`${commentsUrl(bearId)}${query}`, {
    signal,
  });

  await checkResponseOk(response);

  return (await response.json()) as CommentPage;
}

export async function createComment(
  bearId: string,
  author: string,
  text: string
): Promise<Comment> {
  const response = await fetch(commentsUrl(bearId), {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ author, text }),
  });

  await checkResponseOk(response);

  return (await response.json()) as Comment;
}

export async function deleteComment(commentId: string): Promise<void> {
  const response = await fetch(
    `${API_BASE_URL}/api/comments/${encodeURIComponent(commentId)}`,
    { method: 'DELETE', credentials: 'include' }
  );

  await checkResponseOk(response);
}
