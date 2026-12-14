/**
 * The transport on the Node client against real local TCP and TLS servers,
 * as the socket tests of `outbound_transport_test.exs` do. The resolver maps
 * the test host names to 127.0.0.1, and the tests trust that one address.
 * The client never resolves a name: the fake host names have no DNS entry.
 */
import { describe, expect, it, vi } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";
import * as Str from "effect/String";
import { Socket } from "node:net";
import { bytesText } from "../src/Bytes.ts";
import { elixirTerm } from "../src/Errors.ts";
import { HttpClient, PosixReason } from "../src/HttpClient.ts";
import { format } from "../src/IpAddress.ts";
import { makeNodeHttpClient, trustedCertificates } from "../src/node/NodeHttpClient.ts";
import { nodeTcpProbeLayer } from "../src/node/NodeTcpProbe.ts";
import {
  type Method,
  OutboundTransport,
  outboundTransportLayer,
  type TransportOptions,
  type TransportResponse,
} from "../src/OutboundTransport.ts";
import type { Resolver } from "../src/Resolver.ts";
import { address, functionResolver, tableResolver } from "./support/fakes.ts";
import {
  readRequest,
  selfSignedCertificate,
  tcpServer,
  tlsServer,
  waitForClose,
  waitForReset,
  write,
} from "./support/servers.ts";
import { getCACertificates } from "node:tls";

const loopback = address("127.0.0.1");
const loopbackHost = format(loopback);
const certificate = await selfSignedCertificate("tls.test");

const layer = (resolver: Layer.Layer<Resolver>): Layer.Layer<OutboundTransport> =>
  outboundTransportLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HttpClient)(
          makeNodeHttpClient({ certificateAuthorities: [certificate.cert] }),
        ),
        resolver,
        nodeTcpProbeLayer,
      ),
    ),
  );

const localResolver = tableResolver({
  "stream.test": ["127.0.0.1"],
  "tls.test": ["127.0.0.1"],
  "other.test": ["127.0.0.1"],
}).layer;

const defaults: TransportOptions = {
  trustedAddresses: [loopback],
  connectTimeoutMillis: 500,
  receiveTimeoutMillis: 1_000,
  maxRedirects: 0,
  maxRetries: 0,
};

/** One request to a local server. A failure becomes its Elixir term. */
const localRequest = (
  url: string,
  options: TransportOptions = {},
  method: Method = "GET",
): Effect.Effect<TransportResponse | string> =>
  Effect.gen(function* () {
    const transport = yield* OutboundTransport;
    return yield* transport
      .request(url, method, { ...defaults, ...options })
      .pipe(Effect.catch((error) => Effect.succeed(elixirTerm(error))));
  }).pipe(Effect.provide(layer(localResolver)));

const summary = (response: TransportResponse | string): unknown =>
  typeof response === "string" ? response : [response.status, bytesText(response.body)];

describe("the Node client on a local TCP server", () => {
  it.live("writes the request bytes as Mint does", () =>
    Effect.gen(function* () {
      const server = yield* tcpServer((socket) =>
        Effect.gen(function* () {
          const request = yield* readRequest(socket);
          yield* write(socket, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
          return request;
        }),
      );
      const response = yield* localRequest(`http://stream.test:${server.port}/resource?q=1`, {
        headers: [
          ["User-Agent", "Agent/1.0"],
          ["accept", "text/html"],
        ],
      });
      expect(summary(response)).toEqual([200, "ok"]);
      expect(yield* server.first).toBe(
        `GET /resource?q=1 HTTP/1.1\r\nhost: stream.test:${server.port}\r\naccept-encoding: identity\r\nuser-agent: Agent/1.0\r\naccept: text/html\r\n\r\n`,
      );
    }),
  );

  it.live(
    "adds the Mint user agent in front when the caller sends none, and writes a POST body",
    () =>
      Effect.gen(function* () {
        const server = yield* tcpServer((socket) =>
          Effect.gen(function* () {
            const request = yield* readRequest(socket);
            yield* write(socket, "HTTP/1.1 204 No Content\r\n\r\n");
            return request;
          }),
        );
        yield* localRequest(`http://stream.test:${server.port}/`, { body: "{}" }, "POST");
        expect(yield* server.first).toBe(
          `POST / HTTP/1.1\r\nuser-agent: mint/1.11.0\r\ncontent-length: 2\r\nhost: stream.test:${server.port}\r\naccept-encoding: identity\r\n\r\n{}`,
        );
      }),
  );

  it.live("ignores an interim response Content-Length before the final response", () =>
    Effect.gen(function* () {
      const server = yield* tcpServer((socket) =>
        Effect.gen(function* () {
          yield* readRequest(socket);
          yield* write(
            socket,
            "HTTP/1.1 100 Continue\r\nContent-Length: 100\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok",
          );
        }),
      );
      expect(
        summary(
          yield* localRequest(`http://stream.test:${server.port}/resource`, { maxBodySize: 8 }),
        ),
      ).toEqual([200, "ok"]);
    }),
  );

  it.live(
    "rejects an excessive Content-Length before it reads the body, and closes the socket",
    () =>
      Effect.gen(function* () {
        const server = yield* tcpServer((socket) =>
          Effect.gen(function* () {
            yield* readRequest(socket);
            yield* write(
              socket,
              "HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: keep-alive\r\n\r\n",
            );
            return yield* waitForClose(socket, 1_000);
          }),
        );
        expect(
          yield* localRequest(`http://stream.test:${server.port}/resource`, { maxBodySize: 8 }),
        ).toBe("{:body_too_large, 8}");
        expect(yield* server.first).toBe("closed");
      }),
  );

  it.live("stops an oversized chunked response and closes while the server still writes", () =>
    Effect.gen(function* () {
      const server = yield* tcpServer((socket) =>
        Effect.gen(function* () {
          yield* readRequest(socket);
          yield* write(
            socket,
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: keep-alive\r\n\r\n",
          );
          yield* write(socket, "4\r\nabcd\r\n");
          yield* write(socket, "8\r\nefghijkl\r\n");
          return yield* waitForClose(socket, 1_000);
        }),
      );
      expect(
        yield* localRequest(`http://stream.test:${server.port}/resource`, { maxBodySize: 8 }),
      ).toBe("{:body_too_large, 8}");
      expect(yield* server.first).toBe("closed");
    }),
  );

  it.live(
    "returns the final status and closes before an oversized body when the body is not read",
    () =>
      Effect.gen(function* () {
        const modes: ReadonlyArray<readonly [number, boolean | "success"]> = [
          [200, false],
          [410, false],
          [413, false],
          [400, "success"],
          [503, "success"],
        ];
        for (const [status, mode] of modes) {
          const server = yield* tcpServer((socket) =>
            Effect.gen(function* () {
              yield* readRequest(socket);
              yield* write(
                socket,
                `HTTP/1.1 100 Continue\r\nContent-Length: 999999\r\n\r\nHTTP/1.1 ${status} Final\r\nContent-Length: 999999\r\nContent-Encoding: unsupported\r\nConnection: keep-alive\r\n\r\n`,
              );
              return yield* waitForClose(socket, 1_000);
            }),
          );
          expect(
            summary(
              yield* localRequest(`http://stream.test:${server.port}/`, {
                readResponseBody: mode,
                maxBodySize: 4_096,
              }),
            ),
          ).toEqual([status, ""]);
          expect(yield* server.first).toBe("closed");
        }
        const ok = yield* tcpServer((socket) =>
          Effect.andThen(
            readRequest(socket),
            write(socket, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"),
          ),
        );
        expect(
          summary(
            yield* localRequest(`http://stream.test:${ok.port}/`, {
              readResponseBody: "success",
              maxBodySize: 4_096,
            }),
          ),
        ).toEqual([200, "ok"]);
      }),
  );

  it.live("reads HEAD and 304 responses without a body", () =>
    Effect.gen(function* () {
      const head = yield* tcpServer((socket) =>
        Effect.andThen(
          readRequest(socket),
          write(socket, "HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n"),
        ),
      );
      expect(
        summary(
          yield* localRequest(`http://stream.test:${head.port}/`, { maxBodySize: 8 }, "HEAD"),
        ),
      ).toEqual([200, ""]);
      const notModified = yield* tcpServer((socket) =>
        Effect.andThen(
          readRequest(socket),
          write(socket, "HTTP/1.1 304 Not Modified\r\nContent-Length: 1000\r\n\r\n"),
        ),
      );
      expect(
        summary(yield* localRequest(`http://stream.test:${notModified.port}/`, { maxBodySize: 8 })),
      ).toEqual([304, ""]);
    }),
  );

  it.live("reads a body that ends with the connection", () =>
    Effect.gen(function* () {
      const server = yield* tcpServer((socket) =>
        Effect.gen(function* () {
          yield* readRequest(socket);
          yield* write(socket, "HTTP/1.1 200 OK\r\n\r\npart one ");
          yield* Effect.sleep(20);
          yield* write(socket, "part two");
        }),
      );
      expect(summary(yield* localRequest(`http://stream.test:${server.port}/`))).toEqual([
        200,
        "part one part two",
      ]);
    }),
  );

  it.live("follows a redirect to another host on a new pinned connection", () =>
    Effect.gen(function* () {
      const target = yield* tcpServer((socket) =>
        Effect.gen(function* () {
          const request = yield* readRequest(socket);
          yield* write(socket, "HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\ntarget");
          return request;
        }),
      );
      const start = yield* tcpServer((socket) =>
        Effect.andThen(
          readRequest(socket),
          write(
            socket,
            `HTTP/1.1 302 Found\r\nLocation: http://other.test:${target.port}/next\r\nContent-Length: 0\r\n\r\n`,
          ),
        ),
      );
      const response = yield* localRequest(`http://stream.test:${start.port}/`, {
        maxRedirects: 1,
      });
      expect(
        typeof response === "string" ? response : [bytesText(response.body), response.finalUrl],
      ).toEqual(["target", `http://other.test:${target.port}/next`]);
      expect(
        Str.startsWith(
          yield* target.first,
          `GET /next HTTP/1.1\r\nuser-agent: mint/1.11.0\r\nhost: other.test:${target.port}\r\n`,
        ),
      ).toBe(true);
    }),
  );

  it.live("rejects a protocol error, and retries a closed connection once", () =>
    Effect.gen(function* () {
      const invalid = yield* tcpServer((socket) =>
        Effect.andThen(
          readRequest(socket),
          write(socket, "HTTP/1.1 200 OK\r\nX-Bad : value\r\n\r\n"),
        ),
      );
      expect(yield* localRequest(`http://stream.test:${invalid.port}/`)).toBe(
        "%Req.TransportError{reason: :transport_error}",
      );
      const closing = yield* tcpServer((socket) =>
        Effect.andThen(readRequest(socket), write(socket, "HTTP/1.1 200 OK\r\n")),
      );
      expect(yield* localRequest(`http://stream.test:${closing.port}/`, { maxRetries: 1 })).toBe(
        "%Req.TransportError{reason: :closed}",
      );
      expect(closing.connections()).toBe(2);
    }),
  );

  it.live("reports a refused connection as econnrefused after one retry", () =>
    // Port 9 (discard) has no listener on a development machine or a CI runner.
    Effect.map(localRequest("http://stream.test:9/", { maxRetries: 1 }), (response) =>
      expect(response).toBe("%Req.TransportError{reason: :econnrefused}"),
    ),
  );

  it.live("fails a read after the receive timeout and retries it", () =>
    Effect.gen(function* () {
      const server = yield* tcpServer((socket) =>
        Effect.andThen(readRequest(socket), Effect.sleep(2_000)),
      );
      expect(
        yield* localRequest(`http://stream.test:${server.port}/`, {
          receiveTimeoutMillis: 100,
          maxRetries: 1,
        }),
      ).toBe("%Req.TransportError{reason: :timeout}");
      expect(server.connections()).toBe(2);
    }),
  );

  it.live("stops slow response chunks at the total deadline and closes the socket", () =>
    Effect.gen(function* () {
      const server = yield* tcpServer((socket) =>
        Effect.gen(function* () {
          yield* readRequest(socket);
          yield* write(socket, "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n1\r\nx\r\n");
          for (let chunk = 0; chunk < 100; chunk += 1) {
            yield* Effect.sleep(30);
            if (!(yield* write(socket, "1\r\nx\r\n"))) return "closed" as const;
          }
          return yield* waitForClose(socket, 1_000);
        }),
      );
      expect(
        yield* localRequest(`http://stream.test:${server.port}/`, {
          totalTimeoutMillis: 500,
          receiveTimeoutMillis: 5_000,
        }),
      ).toBe("%Req.TransportError{reason: :timeout}");
      expect(yield* server.first).toBe("closed");
    }),
  );

  it.live("reads a multi-chunk response with one readable listener per connection", () =>
    Effect.gen(function* () {
      const chunks = 20;
      const server = yield* tcpServer((socket) =>
        Effect.gen(function* () {
          yield* readRequest(socket);
          yield* write(socket, "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n");
          for (let index = 0; index < chunks; index += 1) {
            yield* Effect.sleep(5);
            yield* write(socket, "4\r\nabcd\r\n");
          }
          yield* write(socket, "0\r\n\r\n");
        }),
      );
      const onSpy = vi.spyOn(Socket.prototype, "on");
      const removeSpy = vi.spyOn(Socket.prototype, "removeListener");
      let readableAdds = 0;
      let readableRemoves = 0;
      const response = yield* localRequest(`http://stream.test:${server.port}/multi`).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            readableAdds = Arr.filter(onSpy.mock.calls, ([event]) => event === "readable").length;
            readableRemoves = Arr.filter(
              removeSpy.mock.calls,
              ([event]) => event === "readable",
            ).length;
            onSpy.mockRestore();
            removeSpy.mockRestore();
          }),
        ),
      );
      expect(summary(response)).toEqual([200, Str.repeat("abcd", chunks)]);
      expect(readableAdds).toBe(1);
      expect(readableRemoves).toBe(1);
    }),
  );

  it.live("reads a slow trickled response when each gap stays within the receive timeout", () =>
    Effect.gen(function* () {
      const chunks = 10;
      const server = yield* tcpServer((socket) =>
        Effect.gen(function* () {
          yield* readRequest(socket);
          yield* write(socket, "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n");
          for (let index = 0; index < chunks; index += 1) {
            yield* Effect.sleep(35);
            yield* write(socket, "2\r\nok\r\n");
          }
          yield* write(socket, "0\r\n\r\n");
        }),
      );
      expect(
        summary(
          yield* localRequest(`http://stream.test:${server.port}/trickle`, {
            receiveTimeoutMillis: 200,
          }),
        ),
      ).toEqual([200, Str.repeat("ok", chunks)]);
    }),
  );

  it.live("fails with timeout and closes the socket when a stream stalls mid-body", () =>
    Effect.gen(function* () {
      const server = yield* tcpServer((socket) =>
        Effect.gen(function* () {
          yield* readRequest(socket);
          yield* write(
            socket,
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\npart\r\n",
          );
          return yield* waitForClose(socket, 1_000);
        }),
      );
      expect(
        yield* localRequest(`http://stream.test:${server.port}/stall`, {
          receiveTimeoutMillis: 100,
        }),
      ).toBe("%Req.TransportError{reason: :timeout}");
      expect(yield* server.first).toBe("closed");
    }),
  );

  it.live("closes the socket when a fiber is interrupted mid-stream", () =>
    Effect.gen(function* () {
      const chunkSent = yield* Deferred.make<void>();
      const server = yield* tcpServer((socket) =>
        Effect.gen(function* () {
          yield* readRequest(socket);
          yield* write(
            socket,
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\npart\r\n",
          );
          yield* Deferred.succeed(chunkSent, undefined);
          return yield* waitForClose(socket, 1_000);
        }),
      );
      const fiber = yield* Effect.forkChild(
        localRequest(`http://stream.test:${server.port}/interrupt`, {
          receiveTimeoutMillis: 5_000,
        }),
      );
      yield* Deferred.await(chunkSent);
      yield* Effect.sleep(20);
      yield* Fiber.interrupt(fiber);
      expect(yield* server.first).toBe("closed");
    }),
  );

  it.live("settles pending and immediate reads as closed when connection.close runs", () =>
    Effect.gen(function* () {
      const server = yield* tcpServer((socket) =>
        Effect.andThen(readRequest(socket), waitForClose(socket, 1_000)),
      );
      const client = makeNodeHttpClient();
      const spec = {
        scheme: "http" as const,
        address: loopbackHost,
        family: "inet" as const,
        port: server.port,
        hostname: "stream.test",
        connectTimeoutMillis: 500,
        method: "GET" as const,
        path: "/close-pending",
        headers: [["host", `stream.test:${server.port}`] as const],
        body: null,
        exchange: { request: 0, attempt: 0 },
      };

      const pendingConnection = yield* client.open(spec);
      const destroySpy = vi.spyOn(Socket.prototype, "destroy");
      let destroyCalls = 0;
      const pendingErrors = yield* Effect.gen(function* () {
        const pendingFibers = yield* Effect.forEach(Arr.range(1, 6), () =>
          Effect.forkChild(pendingConnection.recv(1_000).pipe(Effect.flip)),
        );
        yield* Effect.sleep(20);
        destroySpy.mockClear();
        yield* pendingConnection.close;
        return yield* Effect.forEach(pendingFibers, (fiber) => Fiber.join(fiber));
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            destroyCalls = destroySpy.mock.calls.length;
            destroySpy.mockRestore();
          }),
        ),
      );
      expect(Arr.map(pendingErrors, (error) => error.reason)).toEqual(
        Arr.replicate(new PosixReason({ name: "closed" }), 6),
      );
      expect(destroyCalls).toBe(1);

      const closedConnection = yield* client.open(spec);
      yield* closedConnection.close;
      const immediateError = yield* closedConnection.recv(200).pipe(Effect.flip);
      expect(immediateError.reason).toEqual(new PosixReason({ name: "closed" }));
    }),
  );

  it.live("serves concurrent pending recv calls in FIFO order and isolates timeouts", () =>
    Effect.gen(function* () {
      const releaseHeaders = yield* Deferred.make<void>();
      const server = yield* tcpServer((socket) =>
        Effect.gen(function* () {
          yield* readRequest(socket);
          yield* Deferred.await(releaseHeaders);
          yield* write(socket, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n");
          yield* Effect.sleep(30);
          yield* write(socket, "ok");
        }),
      );
      const client = makeNodeHttpClient();
      const fifoConnection = yield* client.open({
        scheme: "http",
        address: loopbackHost,
        family: "inet",
        port: server.port,
        hostname: "stream.test",
        connectTimeoutMillis: 500,
        method: "GET",
        path: "/fifo",
        headers: [["host", `stream.test:${server.port}`]],
        body: null,
        exchange: { request: 0, attempt: 0 },
      });
      const firstFiber = yield* Effect.forkChild(fifoConnection.recv(1_000));
      const secondFiber = yield* Effect.forkChild(fifoConnection.recv(1_000));
      yield* Effect.sleep(20);
      yield* Deferred.succeed(releaseHeaders, undefined);
      const firstEvents = yield* Fiber.join(firstFiber);
      const secondEvents = yield* Fiber.join(secondFiber);
      yield* fifoConnection.close;
      expect(Arr.map(firstEvents, (event) => event.type)).toEqual(["status", "headers"]);
      expect(Arr.map(secondEvents, (event) => event.type)).toEqual(["data", "done"]);

      const delayedServer = yield* tcpServer((socket) =>
        Effect.gen(function* () {
          yield* readRequest(socket);
          yield* Effect.sleep(120);
          yield* write(socket, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
        }),
      );
      const isolatedConnection = yield* client.open({
        scheme: "http",
        address: loopbackHost,
        family: "inet",
        port: delayedServer.port,
        hostname: "stream.test",
        connectTimeoutMillis: 500,
        method: "GET",
        path: "/isolate-timeout",
        headers: [["host", `stream.test:${delayedServer.port}`]],
        body: null,
        exchange: { request: 1, attempt: 0 },
      });
      const expiringFiber = yield* Effect.forkChild(isolatedConnection.recv(50).pipe(Effect.flip));
      const survivingFiber = yield* Effect.forkChild(isolatedConnection.recv(1_000));
      const expiringError = yield* Fiber.join(expiringFiber);
      const survivingEvents = yield* Fiber.join(survivingFiber);
      yield* isolatedConnection.close;
      expect(expiringError.reason).toEqual(new PosixReason({ name: "timeout" }));
      expect(Arr.map(survivingEvents, (event) => event.type)).toEqual([
        "status",
        "headers",
        "data",
        "done",
      ]);
    }),
  );

  it.live("fails immediately on non-positive recv timeout and cleans up interrupted waiters", () =>
    Effect.gen(function* () {
      const releaseResponse = yield* Deferred.make<void>();
      const server = yield* tcpServer((socket) =>
        Effect.gen(function* () {
          yield* readRequest(socket);
          yield* Deferred.await(releaseResponse);
          yield* write(socket, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
        }),
      );
      const client = makeNodeHttpClient();
      const connection = yield* client.open({
        scheme: "http",
        address: loopbackHost,
        family: "inet",
        port: server.port,
        hostname: "stream.test",
        connectTimeoutMillis: 500,
        method: "GET",
        path: "/timeout-edge",
        headers: [["host", `stream.test:${server.port}`]],
        body: null,
        exchange: { request: 2, attempt: 0 },
      });

      const zeroError = yield* connection.recv(0).pipe(Effect.flip);
      expect(zeroError.reason).toEqual(new PosixReason({ name: "timeout" }));

      const negativeError = yield* connection.recv(-10).pipe(Effect.flip);
      expect(negativeError.reason).toEqual(new PosixReason({ name: "timeout" }));

      const interruptedFiber = yield* Effect.forkChild(connection.recv(60_000));
      yield* Effect.sleep(20);
      yield* Fiber.interrupt(interruptedFiber);

      yield* Deferred.succeed(releaseResponse, undefined);
      const events = yield* connection.recv(1_000);
      yield* connection.close;
      expect(Arr.map(events, (event) => event.type)).toEqual(["status", "headers", "data", "done"]);
    }),
  );

  it.live("handles data arrival and close during a fiber yield before recv registration", () =>
    Effect.gen(function* () {
      const releaseResponse = yield* Deferred.make<void>();
      const server = yield* tcpServer((socket) =>
        Effect.gen(function* () {
          yield* readRequest(socket);
          yield* Deferred.await(releaseResponse);
          yield* write(socket, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
        }),
      );
      const client = makeNodeHttpClient();

      const runFork = Effect.runForkWith(yield* Effect.context<never>());
      const yieldOnceBeforeRegistration = (
        onYield: () => Effect.Effect<void>,
      ): { readonly scheduler: Scheduler.Scheduler; readonly didYield: () => boolean } => {
        const base = new Scheduler.MixedScheduler("async");
        let yielded = false;
        let delayNextTask = false;
        return {
          didYield: () => yielded,
          scheduler: {
            executionMode: "async",
            shouldYield: (fiber) => {
              if (!yielded && fiber.currentOpCount === 1) {
                yielded = true;
                delayNextTask = true;
                return true;
              }
              return base.shouldYield(fiber);
            },
            makeDispatcher: () => {
              const dispatcher = base.makeDispatcher();
              return {
                scheduleTask: (task, priority) => {
                  if (delayNextTask) {
                    delayNextTask = false;
                    runFork(
                      onYield().pipe(
                        Effect.andThen(Effect.sleep(30)),
                        Effect.andThen(Effect.sync(() => dispatcher.scheduleTask(task, priority))),
                      ),
                    );
                    return;
                  }
                  dispatcher.scheduleTask(task, priority);
                },
                flush: () => dispatcher.flush(),
              };
            },
          },
        };
      };

      const dataConnection = yield* client.open({
        scheme: "http",
        address: loopbackHost,
        family: "inet",
        port: server.port,
        hostname: "stream.test",
        connectTimeoutMillis: 500,
        method: "GET",
        path: "/yield-data",
        headers: [["host", `stream.test:${server.port}`]],
        body: null,
        exchange: { request: 3, attempt: 0 },
      });
      const dataYield = yieldOnceBeforeRegistration(() =>
        Effect.asVoid(Deferred.succeed(releaseResponse, undefined)),
      );
      const dataFiber = yield* Effect.forkChild(dataConnection.recv(500)).pipe(
        Effect.provideService(Scheduler.Scheduler, dataYield.scheduler),
      );
      const dataEvents = yield* Fiber.join(dataFiber);
      yield* dataConnection.close;
      expect(dataYield.didYield()).toBe(true);
      expect(Arr.map(dataEvents, (event) => event.type)).toEqual([
        "status",
        "headers",
        "data",
        "done",
      ]);

      const closeServer = yield* tcpServer((socket) =>
        Effect.gen(function* () {
          yield* readRequest(socket);
          yield* Effect.sleep(500);
        }),
      );
      const closeConnection = yield* client.open({
        scheme: "http",
        address: loopbackHost,
        family: "inet",
        port: closeServer.port,
        hostname: "stream.test",
        connectTimeoutMillis: 500,
        method: "GET",
        path: "/yield-close",
        headers: [["host", `stream.test:${closeServer.port}`]],
        body: null,
        exchange: { request: 4, attempt: 0 },
      });
      const closeYield = yieldOnceBeforeRegistration(() => closeConnection.close);
      const closeFiber = yield* Effect.forkChild(closeConnection.recv(500).pipe(Effect.flip)).pipe(
        Effect.provideService(Scheduler.Scheduler, closeYield.scheduler),
      );
      const closeError = yield* Fiber.join(closeFiber);
      expect(closeYield.didYield()).toBe(true);
      expect(closeError.reason).toEqual(new PosixReason({ name: "closed" }));
    }),
  );

  it.live("expires an overdue waiter before rearming or dispatching to a newer waiter", () =>
    Effect.gen(function* () {
      const releaseResponse = yield* Deferred.make<void>();
      const server = yield* tcpServer((socket) =>
        Effect.gen(function* () {
          yield* readRequest(socket);
          yield* Deferred.await(releaseResponse);
          yield* write(socket, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
        }),
      );
      const client = makeNodeHttpClient();
      const connection = yield* client.open({
        scheme: "http",
        address: loopbackHost,
        family: "inet",
        port: server.port,
        hostname: "stream.test",
        connectTimeoutMillis: 500,
        method: "GET",
        path: "/overdue-waiter",
        headers: [["host", `stream.test:${server.port}`]],
        body: null,
        exchange: { request: 5, attempt: 0 },
      });

      const firstFiber = yield* Effect.forkChild(connection.recv(25).pipe(Effect.flip));
      yield* Effect.sleep(5);
      const stallUntil = performance.now() + 50;
      while (performance.now() < stallUntil) {
        // Intentional synchronous stall to simulate event-loop lag.
      }

      const secondFiber = yield* Effect.forkChild(connection.recv(1_000));
      yield* Deferred.succeed(releaseResponse, undefined);

      const firstError = yield* Fiber.join(firstFiber);
      const secondEvents = yield* Fiber.join(secondFiber);
      yield* connection.close;
      expect(firstError.reason).toEqual(new PosixReason({ name: "timeout" }));
      expect(Arr.map(secondEvents, (event) => event.type)).toEqual([
        "status",
        "headers",
        "data",
        "done",
      ]);
    }),
  );

  it.live("caps large finite recv timeouts to the 32-bit socket timer limit", () =>
    Effect.gen(function* () {
      const releaseResponse = yield* Deferred.make<void>();
      const server = yield* tcpServer((socket) =>
        Effect.gen(function* () {
          yield* readRequest(socket);
          yield* Deferred.await(releaseResponse);
          yield* write(socket, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
        }),
      );
      const client = makeNodeHttpClient();
      const connection = yield* client.open({
        scheme: "http",
        address: loopbackHost,
        family: "inet",
        port: server.port,
        hostname: "stream.test",
        connectTimeoutMillis: 500,
        method: "GET",
        path: "/large-timeout",
        headers: [["host", `stream.test:${server.port}`]],
        body: null,
        exchange: { request: 6, attempt: 0 },
      });
      const setTimeoutSpy = vi.spyOn(Socket.prototype, "setTimeout");
      const recvFiber = yield* Effect.forkChild(connection.recv(2_147_483_648));
      yield* Effect.sleep(20);
      yield* Deferred.succeed(releaseResponse, undefined);
      const events = yield* Fiber.join(recvFiber);
      yield* connection.close;
      const armedValues = Arr.map(setTimeoutSpy.mock.calls, ([millis]) => millis);
      setTimeoutSpy.mockRestore();
      expect(armedValues).toContain(2_147_483_647);
      expect(Arr.map(events, (event) => event.type)).toEqual(["status", "headers", "data", "done"]);
    }),
  );
});

describe("the Node client on a local TLS server", () => {
  it.live(
    "connects to the pinned address and uses the URL host for SNI and the certificate check",
    () =>
      Effect.gen(function* () {
        const server = yield* tlsServer(certificate, (socket) =>
          Effect.gen(function* () {
            const request = yield* readRequest(socket);
            yield* write(socket, "HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nsecure");
            return request;
          }),
        );
        expect(summary(yield* localRequest(`https://tls.test:${server.port}/`))).toEqual([
          200,
          "secure",
        ]);
        expect(server.serverNames).toEqual(["tls.test"]);
        expect(
          Str.startsWith(
            yield* server.first,
            `GET / HTTP/1.1\r\nuser-agent: mint/1.11.0\r\nhost: tls.test:${server.port}\r\n`,
          ),
        ).toBe(true);
      }),
  );

  it.live("refuses a certificate that does not match the URL host", () =>
    Effect.gen(function* () {
      const server = yield* tlsServer(certificate, () => Effect.void);
      expect(yield* localRequest(`https://other.test:${server.port}/`)).toBe(
        "%Req.TransportError{reason: :tls_error}",
      );
    }),
  );

  it.live("refuses a certificate from an unknown authority", () =>
    Effect.gen(function* () {
      const server = yield* tlsServer(certificate, () => Effect.void);
      const response = yield* Effect.gen(function* () {
        const transport = yield* OutboundTransport;
        return yield* transport
          .request(`https://tls.test:${server.port}/`, "GET", defaults)
          .pipe(Effect.catch((error) => Effect.succeed(elixirTerm(error))));
      }).pipe(
        Effect.provide(
          outboundTransportLayer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(HttpClient)(makeNodeHttpClient({ certificateAuthorities: [] })),
                localResolver,
                nodeTcpProbeLayer,
              ),
            ),
          ),
        ),
      );
      expect(response).toBe("%Req.TransportError{reason: :tls_error}");
    }),
  );

  it.live("sends no SNI for an IP literal host and checks the IP address in the certificate", () =>
    Effect.gen(function* () {
      const server = yield* tlsServer(certificate, (socket) =>
        Effect.andThen(readRequest(socket), write(socket, "HTTP/1.1 204 No Content\r\n\r\n")),
      );
      expect(summary(yield* localRequest(`https://127.0.0.1:${server.port}/`))).toEqual([204, ""]);
      expect(server.serverNames).toEqual([false]);
    }),
  );

  it.live(
    "reuses one TLS SecureContext across concurrent HTTPS requests without re-reading authorities",
    () =>
      Effect.gen(function* () {
        const server = yield* tlsServer(certificate, (socket) =>
          Effect.andThen(
            readRequest(socket),
            write(socket, "HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nsecure"),
          ),
        );
        const rawAuthorities: Array<string> = [certificate.cert];
        let reads = 0;
        const trackedAuthorities = new Proxy<ReadonlyArray<string>>(rawAuthorities, {
          get(target, prop, receiver) {
            if (prop === Symbol.iterator) {
              reads += 1;
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        const sharedLayer = outboundTransportLayer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(HttpClient)(
                makeNodeHttpClient({ certificateAuthorities: trackedAuthorities }),
              ),
              localResolver,
              nodeTcpProbeLayer,
            ),
          ),
        );
        // Mutating the caller's array after construction must not affect later HTTPS requests.
        rawAuthorities.length = 0;

        const runOne = (url: string) =>
          Effect.gen(function* () {
            const transport = yield* OutboundTransport;
            return yield* transport
              .request(url, "GET", defaults)
              .pipe(Effect.catch((error) => Effect.succeed(elixirTerm(error))));
          });

        const results = yield* Effect.all(
          [
            runOne(`https://tls.test:${server.port}/one`),
            runOne(`https://127.0.0.1:${server.port}/two`),
            runOne(`https://other.test:${server.port}/three`),
          ],
          { concurrency: "unbounded" },
        ).pipe(Effect.provide(sharedLayer));

        expect(summary(results[0]!)).toEqual([200, "secure"]);
        expect(summary(results[1]!)).toEqual([200, "secure"]);
        expect(results[2]).toBe("%Req.TransportError{reason: :tls_error}");
        expect(reads).toBe(1);
      }),
  );

  it.live("fails the connect with a timeout when the TLS handshake does not finish", () =>
    Effect.gen(function* () {
      const silent = yield* tcpServer(() => Effect.sleep(2_000));
      expect(
        yield* localRequest(`https://tls.test:${silent.port}/`, { connectTimeoutMillis: 150 }),
      ).toBe("%Req.TransportError{reason: :timeout}");
    }),
  );

  it.live("reads a multi-chunk TLS response with one readable listener per connection", () =>
    Effect.gen(function* () {
      const chunks = 12;
      const server = yield* tlsServer(certificate, (socket) =>
        Effect.gen(function* () {
          yield* readRequest(socket);
          yield* write(socket, "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n");
          for (let index = 0; index < chunks; index += 1) {
            yield* Effect.sleep(5);
            yield* write(socket, "6\r\nsecure\r\n");
          }
          yield* write(socket, "0\r\n\r\n");
        }),
      );
      const onSpy = vi.spyOn(Socket.prototype, "on");
      const removeSpy = vi.spyOn(Socket.prototype, "removeListener");
      let readableAdds = 0;
      let readableRemoves = 0;
      const response = yield* localRequest(`https://tls.test:${server.port}/multi`).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            readableAdds = Arr.filter(onSpy.mock.calls, ([event]) => event === "readable").length;
            readableRemoves = Arr.filter(
              removeSpy.mock.calls,
              ([event]) => event === "readable",
            ).length;
            onSpy.mockRestore();
            removeSpy.mockRestore();
          }),
        ),
      );
      expect(summary(response)).toEqual([200, Str.repeat("secure", chunks)]);
      expect(readableAdds).toBe(1);
      expect(readableRemoves).toBe(1);
    }),
  );
});

describe("the total deadline on real sockets", () => {
  it.live("stops a TLS handshake that never finishes before the connect timeout", () =>
    Effect.gen(function* () {
      const silent = yield* tcpServer(() => Effect.sleep(5_000));
      const started = yield* Clock.currentTimeMillis;
      const result = yield* localRequest(`https://tls.test:${silent.port}/`, {
        connectTimeoutMillis: 3_000,
        totalTimeoutMillis: 200,
      });
      expect(result).toBe("%Req.TransportError{reason: :timeout}");
      // Without the deadline the request waits 3 000 ms or more. The bound
      // separates the two with room for timers on a busy machine.
      expect((yield* Clock.currentTimeMillis) - started).toBeLessThan(2_500);
    }),
  );

  it.live("stops a request body that the server never reads, and closes the socket", () =>
    Effect.gen(function* () {
      // The server reads nothing until the request has returned, so the write
      // of the body blocks. Then it reads: a closed client socket ends the stream.
      const returned = yield* Deferred.make<void>();
      const server = yield* tcpServer((socket) =>
        Effect.andThen(
          waitForReset(socket, 0).pipe(Effect.andThen(Deferred.await(returned))),
          waitForClose(socket, 3_000),
        ),
      );
      const started = yield* Clock.currentTimeMillis;
      const result = yield* localRequest(
        `http://stream.test:${server.port}/`,
        {
          body: new Uint8Array(32 * 1024 * 1024),
          maxRequestBodySize: 64 * 1024 * 1024,
          totalTimeoutMillis: 300,
        },
        "POST",
      );
      yield* Deferred.succeed(returned, undefined);
      expect(result).toBe("%Req.TransportError{reason: :timeout}");
      // Without the deadline the request waits 3 000 ms or more. The bound
      // separates the two with room for timers on a busy machine.
      expect((yield* Clock.currentTimeMillis) - started).toBeLessThan(2_500);
      expect(yield* server.first).toBe("closed");
    }),
  );
});

describe("DNS rebinding on real sockets", () => {
  it.live("the connection and the TCP probe use the first validated answer", () =>
    Effect.gen(function* () {
      const server = yield* tcpServer((socket) =>
        Effect.andThen(
          readRequest(socket),
          write(socket, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"),
        ),
      );
      let lookups = 0;
      const rebinding = functionResolver((_host, family) => {
        if (family === "inet6") return Effect.succeed([]);
        lookups += 1;
        return Effect.succeed([address(lookups === 1 ? "127.0.0.1" : "10.0.0.1")]);
      });
      const response = yield* Effect.gen(function* () {
        const transport = yield* OutboundTransport;
        return yield* transport.request(`http://rebind.test:${server.port}/`, "GET", defaults);
      }).pipe(Effect.provide(layer(rebinding)), Effect.orDie);
      expect([bytesText(response.body), lookups]).toEqual(["ok", 1]);

      let probeLookups = 0;
      const probeResolver = functionResolver((_host, family) => {
        if (family === "inet6") return Effect.succeed([]);
        probeLookups += 1;
        return Effect.succeed([address(probeLookups === 1 ? "127.0.0.1" : "10.0.0.1")]);
      });
      const reachable = yield* Effect.gen(function* () {
        const transport = yield* OutboundTransport;
        return yield* transport.tcpReachable(`http://reachable.test:${server.port}`, {
          trustedAddresses: [loopback],
          connectTimeoutMillis: 500,
        });
      }).pipe(Effect.provide(layer(probeResolver)));
      expect([reachable, probeLookups]).toEqual([true, 1]);
    }),
  );

  it.live("the TCP probe reports a closed port as unreachable", () =>
    Effect.map(
      Effect.gen(function* () {
        const transport = yield* OutboundTransport;
        return yield* transport.tcpReachable("http://127.0.0.1:9", {
          trustedAddresses: [loopback],
          connectTimeoutMillis: 500,
        });
      }).pipe(Effect.provide(layer(localResolver))),
      (reachable) => expect(reachable).toBe(false),
    ),
  );
});

describe("the trusted certificate authorities", () => {
  it("keeps the bundled store when the system store holds only a few certificates", () => {
    const bundled = getCACertificates("bundled");
    const trusted = trustedCertificates(["SYSTEM ONE", bundled[0] ?? ""], bundled);
    expect(trusted.length).toBe(bundled.length + 1);
    expect(trusted).toContain("SYSTEM ONE");
    expect(new Set(trusted).size).toBe(trusted.length);
  });

  it("trusts the bundled store when the system store is empty", () => {
    expect(trustedCertificates([], ["A", "B"])).toEqual(["A", "B"]);
  });
});
