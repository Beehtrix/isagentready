import * as Cloudflare from "@alchemy.run/cloudflare";
import type { CloudflareRelayNamespace } from "@fallow-cli/beacon/cloudflare";
import { FallowCoverageRelay as BeaconRelay } from "@fallow-cli/beacon/cloudflare-relay";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { gatedCoverageRelay, readApiCoverageSettings } from "./config/apiCoverage.ts";

/**
 * The one sender of API Worker coverage to Fallow Cloud: the `FallowCoverageRelay` class of
 * `@fallow-cli/beacon/cloudflare-relay` on SQLite storage. The generated Worker entry exports
 * only the classes that Alchemy declares, so this object gives each `fetch` and `alarm` to the
 * beacon class.
 */
export class FallowCoverageRelay extends Cloudflare.DurableObject<
  FallowCoverageRelay,
  Cloudflare.DurableObjectShape
>()("FallowCoverageRelay") {}

const BAD_REQUEST = HttpServerResponse.empty({ status: 400 });

export const FallowCoverageRelayLive = FallowCoverageRelay.make(
  // The Worker init reads the same settings and fails on a bad value. Here a bad value turns
  // coverage off.
  Effect.map(
    Effect.orElseSucceed(readApiCoverageSettings, () => null),
    (settings) =>
      Effect.gen(function* () {
        const { raw } = yield* Cloudflare.DurableObjectState;
        const relay = gatedCoverageRelay(new BeaconRelay(raw), settings);
        return {
          fetch: Effect.flatMap(HttpServerRequest.HttpServerRequest, HttpServerRequest.toWeb).pipe(
            Effect.flatMap((request) => Effect.promise(() => relay.fetch(request))),
            Effect.map(HttpServerResponse.fromWeb),
            // Only the conversion of the request can fail: the beacon class answers every request.
            Effect.orElseSucceed(() => BAD_REQUEST),
          ),
          alarm: () => Effect.promise(() => relay.alarm()),
        };
      }),
  ),
);

const isRelayNamespace = (value: unknown): value is CloudflareRelayNamespace =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, "idFromName") === "function" &&
  typeof Reflect.get(value, "get") === "function";

/**
 * The native namespace binding of the relay for the beacon, or null outside workerd. The binding
 * name is the logical id of the class.
 */
export const relayNamespace: Effect.Effect<
  CloudflareRelayNamespace | null,
  never,
  Cloudflare.WorkerEnvironment
> = Effect.gen(function* () {
  const env = yield* Cloudflare.WorkerEnvironment;
  const binding: unknown = env["FallowCoverageRelay"];
  return isRelayNamespace(binding) ? binding : null;
});
