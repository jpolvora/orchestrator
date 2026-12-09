import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';

export interface EventHub {
  /** Number of emissions per event type since process start. */
  counts: Record<string, number>;
  broadcast(type: string, payload: unknown): void;
  close(callback?: () => void): void;
}

/** Attach the WS hub for `/ws` to an HTTP server and fan out JSON events. */
export function createEventHub(server: Server): EventHub {
  const wss = new WebSocketServer({ server, path: '/ws' });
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
