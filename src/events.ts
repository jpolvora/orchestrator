import type { IncomingMessage, Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';

export interface EventHub {
  /** Number of emissions per event type since process start. */
  counts: Record<string, number>;
  broadcast(type: string, payload: unknown): void;
  close(callback?: () => void): void;
}

export interface EventHubOptions {
  /** Reject WS upgrades when this returns false (invalid credentials). */
  authorize?: (req: IncomingMessage) => boolean;
}

/** Attach the WS hub for `/ws` to an HTTP server and fan out JSON events. */
export function createEventHub(
  server: Server,
  options: EventHubOptions = {},
): EventHub {
  const authorize = options.authorize;
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    verifyClient: authorize
      ? (info, callback) => {
          if (authorize(info.req)) {
            callback(true);
          } else {
            callback(false, 401, 'Unauthorized');
          }
        }
      : undefined,
  });
  const counts: Record<string, number> = {};

  return {
    counts,
    broadcast(type, payload) {
      counts[type] = (counts[type] ?? 0) + 1;
      const message = JSON.stringify({ type, payload });
      for (const client of wss.clients) {
        if (client.readyState === WebSocket.OPEN) {
          client.send(message);
        }
      }
    },
    close(callback) {
      for (const client of wss.clients) {
        client.terminate();
      }
      wss.close(callback);
    },
  };
}
