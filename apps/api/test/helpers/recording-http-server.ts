import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A real HTTP server on an ephemeral loopback port, for proving an adapter's
 * cancellation behavior against the REAL global `fetch` (ticket f62d62a),
 * not a stub that merely assumes fetch honors its signal.
 *
 * Every request is recorded SERVER-SIDE, with how it ended:
 *  - "answered": the server wrote the full response.
 *  - "cancelled": the client closed the connection before the response was
 *    written, i.e. the request was genuinely cancelled at the network level
 *    (what `fetch` does when its signal aborts), not abandoned while still
 *    running.
 *  - "pending": still waiting on its delay.
 *
 * `route(path)` decides each response: its delay, status, body and headers.
 */
export type RecordedRequest = {
  path: string;
  outcome: "pending" | "answered" | "cancelled";
};

export type Route = {
  delayMs?: number;
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
};

export type RecordingServer = {
  origin: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
};

/**
 * The REAL global `fetch`, wrapped only to record each call the moment the
 * adapter issues it. Pair with `startRecordingServer`: this is the
 * client-side count ("did the adapter START another request after the
 * abort?"), exact at any instant, while the server's count can lag a
 * request already on the wire under load. Requests still go over real HTTP.
 */
export function countingFetch(): { fetchImpl: typeof fetch; issued: string[] } {
  const issued: string[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    issued.push(String(input));
    return fetch(input, init);
  };
  return { fetchImpl, issued };
}

export async function startRecordingServer(
  route: (path: string) => Route,
): Promise<RecordingServer> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const record: RecordedRequest = { path: req.url ?? "", outcome: "pending" };
    requests.push(record);
    const answer = route(record.path);
    const timer = setTimeout(() => {
      res.writeHead(answer.status ?? 200, {
        "content-type": "application/json",
        ...answer.headers,
      });
      res.end(answer.body === undefined ? "" : JSON.stringify(answer.body));
    }, answer.delayMs ?? 0);
    res.on("finish", () => {
      record.outcome = "answered";
    });
    res.on("close", () => {
      if (!res.writableFinished) {
        clearTimeout(timer);
        record.outcome = "cancelled";
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
