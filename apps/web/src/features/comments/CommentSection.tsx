import { useEffect, useRef, useState, type JSX } from 'react';
import { useOutletContext } from 'react-router-dom';
import type { User } from '../layout/SessionControls';
import { errorMessage } from '../../api-error';
import {
  createComment,
  deleteComment,
  loadComments,
  subscribeToCommentChanges,
} from './api';
import CommentForm from './CommentForm';
import CommentList from './CommentList';
import type { Comment } from './types';

interface CommentSectionProps {
  bearId: string;
}

export default function CommentSection({
  bearId,
}: CommentSectionProps): JSX.Element {
  const user = useOutletContext<User | null>();
  const [isOpen, setIsOpen] = useState(false);
  const [comments, setComments] = useState<Comment[]>([]);
  const [liveComments, setLiveComments] = useState<Comment[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pageCount, setPageCount] = useState(1);
  const [revision, setRevision] = useState(0);
  const connectedAt = useRef<string | null>(null);
  const restoreSince = useRef<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    return subscribeToCommentChanges(bearId, {
      created: (comment) => {
        setLiveComments((current) => [
          ...current.filter(({ id }) => id !== comment.id),
          comment,
        ]);
        if (restoreSince.current !== null) setRevision((value) => value + 1);
      },
      deleted: (commentId) => {
        setLiveComments((current) =>
          current.filter(({ id }) => id !== commentId)
        );
        setComments((current) => current.filter(({ id }) => id !== commentId));
        setRevision((value) => value + 1);
      },
      reset: (serverTime) => {
        restoreSince.current = connectedAt.current;
        connectedAt.current ??= serverTime;
        setRevision((value) => value + 1);
      },
    });
  }, [bearId, isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const controller = new AbortController();

    const load = async (): Promise<void> => {
      try {
        const since = restoreSince.current;
        const items: Comment[] = [];
        const missed: Comment[] = [];
        let cursor: string | null = null;
        let visibleCursor: string | null = null;
        for (let index = 0; ; index++) {
          const page = await loadComments(bearId, controller.signal, cursor);
          cursor = page.nextCursor;
          if (index < pageCount) {
            items.push(...page.items);
            visibleCursor = cursor;
          } else if (since !== null) {
            missed.push(
              ...page.items.filter(({ createdAt }) => createdAt >= since)
            );
          }
          if (cursor === null || (since === null && index + 1 === pageCount))
            break;
        }
        if (controller.signal.aborted) return;
        if (since !== null) {
          setLiveComments(missed);
          restoreSince.current = null;
        }
        setComments(items);
        setNextCursor(visibleCursor);
        setError(null);
      } catch (loadError) {
        if (controller.signal.aborted) return;
        console.error('Failed to load comments:', loadError);
        setError(
          errorMessage(loadError, 'We could not load the comments right now.')
        );
      } finally {
        if (!controller.signal.aborted) setIsLoading(false);
      }
    };

    void load();

    return () => {
      controller.abort();
    };
  }, [bearId, isOpen, pageCount, revision]);

  // Resolves to true if the comment was saved, so the form knows to reset.
  const addComment = async (author: string, text: string): Promise<boolean> => {
    try {
      const created = await createComment(bearId, author, text);
      setLiveComments((current) => [
        ...current.filter(({ id }) => id !== created.id),
        created,
      ]);
      setError(null);
      return true;
    } catch (createError) {
      console.error('Failed to create comment:', createError);
      setError(
        errorMessage(
          createError,
          'We could not save your comment. Please try again.'
        )
      );
      return false;
    }
  };

  const removeComment = async (commentId: string): Promise<void> => {
    try {
      await deleteComment(commentId);
      setLiveComments((current) =>
        current.filter(({ id }) => id !== commentId)
      );
      setComments((current) => current.filter(({ id }) => id !== commentId));
      setError(null);
    } catch (deleteError) {
      console.error('Failed to delete comment:', deleteError);
      setError(
        errorMessage(
          deleteError,
          'We could not delete the comment. Please try again.'
        )
      );
    }
  };

  const visibleComments = new Map(
    comments.map((comment) => [comment.id, comment])
  );
  for (const comment of liveComments) visibleComments.set(comment.id, comment);

  return (
    <section className="comments">
      <button
        type="button"
        className="show-hide"
        aria-expanded={isOpen}
        onClick={() => {
          setIsOpen((prev) => !prev);
        }}
      >
        {isOpen ? 'Hide comments' : 'Show comments'}
      </button>

      {isOpen && (
        <div className="comment-wrapper">
          {user === null ? (
            <p>Log in to add a comment.</p>
          ) : (
            <>
              <h3>Add comment</h3>
              <CommentForm onAdd={addComment} />
            </>
          )}
          <h3>Comments</h3>
          {error !== null && (
            <p className="bears-error" role="alert">
              {error}
            </p>
          )}
          {isLoading ? (
            <p role="status">Loading comments…</p>
          ) : (
            <CommentList
              comments={[...visibleComments.values()].sort((a, b) => {
                const byDate = a.createdAt.localeCompare(b.createdAt);
                return byDate === 0 ? a.id.localeCompare(b.id) : byDate;
              })}
              user={user}
              onDelete={(commentId) => {
                void removeComment(commentId);
              }}
            />
          )}
          {nextCursor !== null && (
            <button
              type="button"
              onClick={() => {
                setPageCount((value) => value + 1);
              }}
            >
              Load more comments
            </button>
          )}
        </div>
      )}
    </section>
  );
}
