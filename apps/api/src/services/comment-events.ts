import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

import type { Comment } from '../schemas/comment.js';

type CommentEvent =
  | { type: 'comment.created'; data: Comment }
  | { type: 'comment.deleted'; data: { commentId: string } };

type StoredEvent = CommentEvent & { sequence: number; bearId: string };

interface CommentEventBus {
  publish: (bearId: string, change: CommentEvent) => void;
  subscribe: (
    bearId: string,
    lastEventId: string | undefined,
    send: (frame: string) => void
  ) => () => void;
}

const HISTORY_LIMIT = 256;

export function createCommentEventBus(): CommentEventBus {
  const epoch = randomUUID();
  const history: StoredEvent[] = [];
  const bus = new EventEmitter().setMaxListeners(0);
  let sequence = 0;

  const eventId = (position: number): string => `${epoch}:${position}`;
  const frame = (event: StoredEvent): string =>
    `id: ${eventId(event.sequence)}\nevent: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`;

  return {
    publish(bearId: string, change: CommentEvent): void {
      const event = { sequence: ++sequence, bearId, ...change };
      history.push(event);
      if (history.length > HISTORY_LIMIT) history.shift();
      bus.emit(`bear:${bearId}`, frame(event));
    },

    subscribe(
      bearId: string,
      lastEventId: string | undefined,
      send: (frame: string) => void
    ): () => void {
      bus.on(`bear:${bearId}`, send);

      const [previousEpoch, offset, extra] = lastEventId?.split(':', 3) ?? [];
      const previous =
        offset !== undefined && /^\d+$/.test(offset) ? Number(offset) : NaN;
      const oldest = history[0]?.sequence ?? sequence + 1;
      if (
        previousEpoch === epoch &&
        extra === undefined &&
        Number.isSafeInteger(previous) &&
        previous >= oldest - 1 &&
        previous <= sequence
      ) {
        send(': connected\n\n');
        for (const event of history) {
          if (event.bearId === bearId && event.sequence > previous)
            send(frame(event));
        }
      } else {
        // Take a fresh snapshot after subscribing, including after a restart.
        send(
          `id: ${eventId(sequence)}\nevent: comments.reset\ndata: ${JSON.stringify(new Date().toISOString())}\n\n`
        );
      }

      return () => {
        bus.off(`bear:${bearId}`, send);
      };
    },
  };
}
