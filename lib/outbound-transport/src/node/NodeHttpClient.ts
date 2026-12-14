/**
 * The `HttpClient` on Node sockets. A port of `OutboundTransport.MintClient`
 * with the Mint HTTP/1 client in passive mode.
 *
 * The socket connects to the pinned address. It never resolves a name: the
 * host is an IP literal, and the `lookup` function fails if Node calls it.
 * HTTPS uses the URL host for SNI and for the certificate check. One `recv`
 * is one read of the socket, as `Mint.HTTP.recv(conn, 0, timeout)`.
 */
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { isIP, type LookupFunction, Socket, connect as netConnect } from "node:net";
import {
  type ConnectionOptions,
  type SecureContext,
  type TLSSocket,
  checkServerIdentity,
  connect as tlsConnect,
  createSecureContext,
  getCACertificates,
} from "node:tls";
import {
  type ClientReason,
  type ClientStage,
  type Connection,
  HttpClient,
  HttpClientError,
  OtherReason,
  PosixReason,
  ProtocolReason,
  type RequestSpec,
  type ResponseEvent,
  TlsReason,
} from "../HttpClient.ts";
import { type DecodeResult, makeHttp1Decoder } from "./Http1Decoder.ts";
import { encodeRequest } from "./Http1Request.ts";
import {
  alpnProtocols,
  cipherSuites,
  signatureAlgorithms,
  supportedGroups,
  tlsVersions,
} from "../TlsProfile.ts";

/** Node error codes with another Erlang name. Erlang reports a reset as `closed`. */
const posixNames: Readonly<Record<string, string>> = {
  ECONNRESET: "closed",
  EPIPE: "closed",
  ERR_SOCKET_CLOSED: "closed",
  ERR_STREAM_DESTROYED: "closed",
  ERR_STREAM_WRITE_AFTER_END: "closed",
};

const tlsCodes =
  /^(ERR_SSL_|ERR_TLS_|CERT_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_|HOSTNAME_MISMATCH|INVALID_PURPOSE|CERT_CHAIN_TOO_LONG)/;

const errorCode = (cause: unknown): string | undefined =>
  cause instanceof Error && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;

/** The Mint reason of a Node socket or TLS error. */
export const nodeErrorReason = (cause: unknown): ClientReason => {
  const code = errorCode(cause);
  const message = cause instanceof Error ? cause.message : String(cause);
  if (code === undefined) return new OtherReason({ detail: message });
  const posix = posixNames[code];
  if (posix !== undefined) return new PosixReason({ name: posix });
  if (tlsCodes.test(code)) return new TlsReason({ detail: code });
  if (/^E[A-Z0-9]+$/.test(code)) return new PosixReason({ name: Str.toLowerCase(code) });
  return new OtherReason({ detail: code });
};

const clientError = (stage: ClientStage, reason: ClientReason): HttpClientError =>
  new HttpClientError({ stage, reason });

/** Node must not resolve a name: the transport pinned the address. */
const refuseLookup: LookupFunction = (hostname, _options, callback) => {
  callback(
    Object.assign(new Error(`refused DNS lookup of ${hostname}`), { code: "ENOTFOUND" }),
    "",
    4,
  );
};

/**
 * The trusted certificate authorities: the store of the operating system,
 * as `:public_key.cacerts_get/0` of the Elixir runtime, and the bundled
 * Mozilla store of Node. The system store alone is not enough: on macOS
 * `getCACertificates("system")` gives only the certificates that a user or
 * an administrator added (16 on a test machine, against 118 bundled), and
 * then every public site fails with `tls_error`.
 */
export const trustedCertificates = (
  system: ReadonlyArray<string>,
  bundled: ReadonlyArray<string>,
): ReadonlyArray<string> => [...new Set([...system, ...bundled])];

const systemCertificates = (): ReadonlyArray<string> =>
  trustedCertificates(getCACertificates("system"), getCACertificates("bundled"));

/** OpenSSL refused a pinned TLS setting: the runtime does not know it. */
const unsupportedProfile = (): HttpClientError =>
  clientError("connect", new TlsReason({ detail: "ERR_TLS_PROFILE_UNSUPPORTED" }));

/**
 * The context pins the TLS client parameters of `TlsProfile.ts`, so a
 * runtime update does not change the JA4 fingerprint of the scanner. When
 * OpenSSL refuses a pinned setting, for example an unknown signature
 * algorithm, the connect fails with a TLS error. OpenSSL drops an unknown
 * cipher from a list with other known ciphers: the JA4 test detects that.
 */
const buildSecureContext = (
  ca: ReadonlyArray<string>,
): Effect.Effect<SecureContext, HttpClientError> =>
  Effect.try({
    try: () =>
      createSecureContext({
        ca: [...ca],
        minVersion: tlsVersions.min,
        maxVersion: tlsVersions.max,
        ciphers: Arr.join(cipherSuites, ":"),
        ecdhCurve: supportedGroups,
        sigalgs: Arr.join(signatureAlgorithms, ":"),
      }),
    catch: unsupportedProfile,
  });

type SecureContextGetter = () => Effect.Effect<SecureContext, HttpClientError>;

/** Builds the context on first use and keeps it. A failed build is not kept. */
const cachedContext = (ca: () => ReadonlyArray<string>): SecureContextGetter => {
  let cached: SecureContext | undefined;
  return () =>
    cached === undefined
      ? Effect.map(
          Effect.suspend(() => buildSecureContext(ca())),
          (context) => (cached = context),
        )
      : Effect.succeed(cached);
};

/**
 * Reuses one OpenSSL `SecureContext` for the system and bundled certificate
 * stores so HTTPS connections do not parse every trusted root certificate on
 * each handshake.
 */
const getDefaultSecureContext: SecureContextGetter = cachedContext(systemCertificates);

/** Options of the Node client. */
interface NodeHttpClientOptions {
  /** The trusted certificate authorities in PEM. The default is the system store. */
  readonly certificateAuthorities?: ReadonlyArray<string>;
}

const makeSecureContextGetter = (options: NodeHttpClientOptions): SecureContextGetter => {
  if (options.certificateAuthorities === undefined) {
    return getDefaultSecureContext;
  }
  const authorities = [...options.certificateAuthorities];
  return cachedContext(() => authorities);
};

const tlsOptions = (spec: RequestSpec, secureContext: SecureContext): ConnectionOptions => ({
  host: spec.address,
  port: spec.port,
  lookup: refuseLookup,
  // Node refuses an IP address as the server name (RFC 6066).
  ...(isIP(spec.hostname) === 0 ? { servername: spec.hostname } : {}),
  checkServerIdentity: (_host, certificate) => checkServerIdentity(spec.hostname, certificate),
  secureContext,
  ALPNProtocols: [...alpnProtocols],
});

/**
 * What happened on the socket while no read waits. The listeners stay for
 * the life of the socket, so an error never goes without a listener.
 */
interface SocketState {
  failure: unknown;
  ended: boolean;
  notify: (() => void) | undefined;
}

interface OpenSocket {
  readonly socket: Socket | TLSSocket;
  readonly state: SocketState;
}

const watch = (socket: Socket): SocketState => {
  const state: SocketState = { failure: undefined, ended: false, notify: undefined };
  socket.on("error", (cause) => {
    state.failure ??= cause;
    state.notify?.();
  });
  const onEnd = (): void => {
    state.ended = true;
    state.notify?.();
  };
  socket.on("end", onEnd);
  socket.on("close", onEnd);
  return state;
};

const timeoutError = (stage: ClientStage): HttpClientError =>
  clientError(stage, new PosixReason({ name: "timeout" }));

/** Opens the socket. TCP connect and the TLS handshake share the connect timeout, as `:ssl.connect/4`. */
const connectSocket = (
  spec: RequestSpec,
  secureContext: SecureContext | null,
): Effect.Effect<OpenSocket, HttpClientError> =>
  Effect.callback<OpenSocket, HttpClientError>((resume) => {
    const socket =
      secureContext === null
        ? netConnect({ host: spec.address, port: spec.port, lookup: refuseLookup })
        : tlsConnect(tlsOptions(spec, secureContext));
    const state = watch(socket);
    const readyEvent = spec.scheme === "https" ? "secureConnect" : "connect";
    const cleanup = (): void => {
      socket.removeListener(readyEvent, onReady);
      socket.removeListener("error", onError);
    };
    const onReady = (): void => {
      cleanup();
      resume(Effect.succeed({ socket, state }));
    };
    const onError = (cause: unknown): void => {
      cleanup();
      state.failure = undefined;
      socket.destroy();
      resume(Effect.fail(clientError("connect", nodeErrorReason(cause))));
    };
    socket.once(readyEvent, onReady);
    socket.once("error", onError);
    // A timeout interrupts the wait: the socket closes.
    return Effect.sync(() => {
      cleanup();
      socket.destroy();
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: spec.connectTimeoutMillis,
      orElse: () => Effect.fail(timeoutError("connect")),
    }),
  );

const writeAll = (socket: Socket, bytes: Uint8Array): Effect.Effect<void, HttpClientError> =>
  Effect.callback<void, HttpClientError>((resume) => {
    socket.write(bytes, (cause) => {
      resume(
        cause === null || cause === undefined
          ? Effect.void
          : Effect.fail(clientError("request", nodeErrorReason(cause))),
      );
    });
  });

const maxTimerMillis = 2_147_483_647;

type ReadResume = (effect: Effect.Effect<ReadonlyArray<ResponseEvent>, HttpClientError>) => void;

interface ReadWaiter {
  readonly resume: ReadResume;
  readonly deadline: number;
  settled: boolean;
}

/** The read side of one connection: socket events become reads of a passive socket. */
const makeConnection = ({ socket, state }: OpenSocket, method: string): Connection => {
  const decoder = makeHttp1Decoder(method);
  const waiters: Array<ReadWaiter> = [];
  let destroyed = false;
  let draining = false;
  let armed = false;

  const takeExpiredWaiters = (now: number): Array<ReadWaiter> => {
    const expired: Array<ReadWaiter> = [];
    let writeIndex = 0;
    for (const waiter of waiters) {
      if (waiter.deadline <= now) {
        expired.push(waiter);
      } else {
        waiters[writeIndex] = waiter;
        writeIndex += 1;
      }
    }
    waiters.length = writeIndex;
    return expired;
  };

  const settleExpired = (expired: ReadonlyArray<ReadWaiter>): void => {
    for (const waiter of expired) settleWaiter(waiter, Effect.fail(timeoutError("recv")));
  };

  const armTimeout = (now: number): void => {
    if (destroyed || waiters.length === 0) {
      if (armed) {
        armed = false;
        socket.setTimeout(0);
      }
      return;
    }
    let earliest = Number.POSITIVE_INFINITY;
    for (const waiter of waiters) {
      if (waiter.deadline < earliest) earliest = waiter.deadline;
    }
    if (!Number.isFinite(earliest)) {
      if (armed) {
        armed = false;
        socket.setTimeout(0);
      }
      return;
    }
    const remaining = Math.max(1, Math.ceil(earliest - now));
    armed = true;
    socket.setTimeout(Math.min(remaining, maxTimerMillis));
  };

  const settleWaiter = (
    waiter: ReadWaiter,
    effect: Effect.Effect<ReadonlyArray<ResponseEvent>, HttpClientError>,
  ): void => {
    if (waiter.settled) return;
    waiter.settled = true;
    waiter.resume(effect);
  };

  const onSocketTimeout = (): void => {
    armed = false;
    const now = performance.now();
    const expired = takeExpiredWaiters(now);
    armTimeout(now);
    settleExpired(expired);
  };

  const destroySocket = (): void => {
    if (destroyed) return;
    destroyed = true;
    state.ended = true;
    state.notify = undefined;
    if (armed) {
      armed = false;
      socket.setTimeout(0);
    }
    socket.removeListener("readable", onSocketEvent);
    socket.removeListener("timeout", onSocketTimeout);
    socket.destroy();
    onSocketEvent();
  };

  const handleDecodeResult = ({
    events,
    error,
  }: DecodeResult): Effect.Effect<ReadonlyArray<ResponseEvent>, HttpClientError> => {
    if (error === undefined) return Effect.succeed(events);
    destroySocket();
    return Effect.fail(clientError("recv", error));
  };

  const onDecoderDefect = (): HttpClientError => {
    destroySocket();
    return clientError("recv", new ProtocolReason({ name: "decoder_failure" }));
  };

  /**
   * Runs the decoder for one read. A defect of the decoder becomes a protocol
   * error of the read, so it never escapes from a socket listener.
   */
  const decoded = (
    run: () => DecodeResult,
  ): Effect.Effect<ReadonlyArray<ResponseEvent>, HttpClientError> =>
    Effect.flatMap(Effect.try({ try: run, catch: onDecoderDefect }), handleDecodeResult);

  const failed = (reason: ClientReason): DecodeResult => ({ events: [], error: reason });

  const closedFailure: Effect.Effect<
    ReadonlyArray<ResponseEvent>,
    HttpClientError
  > = Effect.suspend(() => {
    destroySocket();
    return Effect.fail(clientError("recv", new PosixReason({ name: "closed" })));
  });

  /** One read: data, the end of the stream, an error, or nothing yet. */
  const readOnce = (): Effect.Effect<ReadonlyArray<ResponseEvent>, HttpClientError> | undefined => {
    if (decoder.closed()) return closedFailure;
    const chunk: unknown = socket.read();
    if (chunk instanceof Uint8Array) return decoded(() => decoder.handleData(chunk));
    if (state.failure !== undefined) {
      const reason = nodeErrorReason(state.failure);
      return decoded(() => {
        decoder.handleClose();
        return failed(reason);
      });
    }
    if (state.ended || socket.readableEnded || socket.destroyed) {
      return decoded(() => decoder.handleClose());
    }
    return undefined;
  };

  const onSocketEvent = (): void => {
    if (draining || waiters.length === 0) return;
    draining = true;
    const now = performance.now();
    const expired = takeExpiredWaiters(now);
    const settled: Array<{
      readonly waiter: ReadWaiter;
      readonly effect: Effect.Effect<ReadonlyArray<ResponseEvent>, HttpClientError>;
    }> = [];
    while (waiters.length > 0) {
      const next = readOnce();
      if (next === undefined) break;
      const waiter = waiters.shift();
      if (waiter !== undefined) settled.push({ waiter, effect: next });
    }
    draining = false;
    armTimeout(now);
    settleExpired(expired);
    for (const item of settled) settleWaiter(item.waiter, item.effect);
  };

  state.notify = onSocketEvent;
  socket.on("readable", onSocketEvent);
  socket.on("timeout", onSocketTimeout);

  /** Waits for the next socket event that gives a read result, or fails on timeout. */
  const waitForRead = (
    timeoutMillis: number,
  ): Effect.Effect<ReadonlyArray<ResponseEvent>, HttpClientError> =>
    Effect.callback<ReadonlyArray<ResponseEvent>, HttpClientError>((resume) => {
      const ready = readOnce();
      if (ready !== undefined) {
        resume(ready);
        return;
      }
      if (timeoutMillis <= 0 || Number.isNaN(timeoutMillis)) {
        resume(Effect.fail(timeoutError("recv")));
        return;
      }
      const now = performance.now();
      const expired = takeExpiredWaiters(now);
      const deadline = Number.isFinite(timeoutMillis)
        ? now + timeoutMillis
        : Number.POSITIVE_INFINITY;
      const waiter: ReadWaiter = { resume, deadline, settled: false };
      waiters.push(waiter);
      armTimeout(now);
      settleExpired(expired);
      return Effect.sync(() => {
        waiter.settled = true;
        const index = waiters.indexOf(waiter);
        if (index !== -1) waiters.splice(index, 1);
        const cancelNow = performance.now();
        const cancelExpired = takeExpiredWaiters(cancelNow);
        armTimeout(cancelNow);
        settleExpired(cancelExpired);
      });
    });

  const recv = (
    timeoutMillis: number,
  ): Effect.Effect<ReadonlyArray<ResponseEvent>, HttpClientError> =>
    Effect.suspend(() => readOnce() ?? waitForRead(timeoutMillis));

  return { recv, close: Effect.sync(destroySocket) };
};

/** Encodes and writes the request on an open socket. */
const sendRequest = (
  spec: RequestSpec,
  opened: OpenSocket,
): Effect.Effect<Connection, HttpClientError> =>
  Effect.gen(function* () {
    const request = encodeRequest(spec);
    if (typeof request === "string")
      return yield* clientError("request", new ProtocolReason({ name: request }));
    yield* writeAll(opened.socket, request);
    return makeConnection(opened, spec.method);
  });

/** The TLS context of an HTTPS request, or `null` for plain HTTP. */
const secureContextFor = (
  spec: RequestSpec,
  getSecureContext: SecureContextGetter,
): Effect.Effect<SecureContext | null, HttpClientError> =>
  spec.scheme === "https" ? getSecureContext() : Effect.succeed(null);

/**
 * Connects and sends the request. Each step can be interrupted. A failure or
 * an interruption after the connect closes the socket.
 */
const open = (
  spec: RequestSpec,
  getSecureContext: SecureContextGetter,
): Effect.Effect<Connection, HttpClientError> =>
  Effect.uninterruptibleMask((restore) =>
    secureContextFor(spec, getSecureContext).pipe(
      Effect.flatMap((secureContext) => restore(connectSocket(spec, secureContext))),
      Effect.flatMap((opened) =>
        restore(sendRequest(spec, opened)).pipe(
          Effect.onError(() => Effect.sync(() => opened.socket.destroy())),
        ),
      ),
    ),
  );

/** The client on Node `net` and `tls` sockets. */
export const makeNodeHttpClient = (options: NodeHttpClientOptions = {}): HttpClient["Service"] => {
  const getSecureContext = makeSecureContextGetter(options);
  return HttpClient.of({ open: (spec) => open(spec, getSecureContext) });
};

export const nodeHttpClientLayer: Layer.Layer<HttpClient> =
  Layer.succeed(HttpClient)(makeNodeHttpClient());
