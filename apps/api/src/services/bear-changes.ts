import { Client } from 'pg';
import type { FastifyInstance } from 'fastify';

export const BEARS_CHANGED = 'bears_changed';

export async function listenForBearChanges(
  app: FastifyInstance,
  connectionString: string,
  invalidate: () => void
): Promise<void> {
  let client: Client;
  let retry: NodeJS.Timeout | undefined;
  let stopped = false;

  async function connect(): Promise<void> {
    const listener = new Client({
      connectionString,
      connectionTimeoutMillis: 3000,
    });
    client = listener;
    listener.on('notification', invalidate);
    listener.on('error', (err) => {
      app.log.warn({ err }, 'Bear cache listener disconnected');
    });
    listener.once('end', () => {
      invalidate();
      if (!stopped) {
        retry = setTimeout(() => {
          void connect();
        }, 1000);
      }
    });

    // Invalidate bear cache after DB change
    try {
      await listener.connect();
      await listener.query(`LISTEN ${BEARS_CHANGED}`);
      invalidate();
    } catch (err) {
      app.log.warn({ err }, 'Could not listen for bear changes');
      await listener.end();
    }
  }

  app.addHook('onClose', async () => {
    stopped = true;
    clearTimeout(retry);
    await client.end();
  });

  await connect();
}
