/**
 * The OpenAPI document of `IsAgentReadyApi` and its conversion to OpenAPI
 * 3.0. `pnpm api:contract` compares the whole document with the published
 * contract; these tests pin the conversion rules one by one.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OutcomeDailyMetric } from "../src/http/contract/schemas/Outcomes.ts";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import { compareDifferences, differences } from "../contract/differences.ts";
import { includeAnnotationKey } from "../src/http/contract/annotationKeys.ts";
import { contractDocument } from "../src/http/contract/document.ts";
import { rawJsonSchema } from "../src/http/contract/jsonSchema.ts";
import { hoistSharedParameters, toSchema30 } from "../src/http/contract/openApi.ts";

describe("toSchema30", () => {
  it("turns a null branch into nullable", () => {
    expect(toSchema30({ anyOf: [{ type: "string", format: "uri" }, { type: "null" }] })).toEqual({
      type: "string",
      format: "uri",
      nullable: true,
    });
    expect(toSchema30({ type: ["integer", "null"] })).toEqual({ type: "integer", nullable: true });
  });

  it("keeps a nullable reference as allOf, with the type that the contract states", () => {
    expect(
      toSchema30({
        anyOf: [{ $ref: "#/components/schemas/X" }, { type: "null" }],
        description: "d",
        "x-ref-type": "object",
      }),
    ).toEqual({
      type: "object",
      allOf: [{ $ref: "#/components/schemas/X" }],
      description: "d",
      nullable: true,
    });
  });

  it("writes the first example as example", () => {
    expect(toSchema30({ type: "string", examples: ["a", "b"] })).toEqual({
      type: "string",
      example: "a",
    });
  });

  it("drops the bounds of a safe integer, keeps the other bounds", () => {
    expect(toSchema30({ type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER })).toEqual({
      type: "integer",
      minimum: 1,
    });
  });

  it("applies the markers of the schema helpers", () => {
    expect(
      toSchema30({ type: "object", additionalProperties: false, "x-open-object": true }),
    ).toEqual({ type: "object" });
    expect(
      toSchema30({
        type: "object",
        additionalProperties: {},
        propertyNames: { type: "string" },
        "x-additional-properties": true,
      }),
    ).toEqual({ type: "object", additionalProperties: true });
    expect(
      toSchema30({ anyOf: [{ type: "string" }, { type: "integer" }], "x-one-of": true }),
    ).toEqual({ oneOf: [{ type: "string" }, { type: "integer" }] });
    expect(toSchema30({ type: "string", enum: ["3"], "x-untyped": true })).toEqual({ enum: ["3"] });
    expect(toSchema30({ type: "number", enum: [100] })).toEqual({ type: "integer", enum: [100] });
  });

  it("passes a raw JSON Schema through as it is", () => {
    const raw = { type: "object", oneOf: [{ properties: { a: { enum: [null] } } }] };
    expect(toSchema30({ "x-json-schema": raw })).toBe(raw);
  });

  it("resolves a lazy raw JSON Schema provider only during conversion", () => {
    let calls = 0;
    const raw = { type: "object", properties: { ok: { type: "boolean" } } };
    const lazy = rawJsonSchema(() => {
      calls += 1;
      return raw;
    });
    expect(calls).toBe(0);
    const jsonSchema = Schema.toJsonSchemaDocument(lazy, { includeAnnotationKey }).schema;
    expect(calls).toBe(0);
    expect(toSchema30(jsonSchema)).toBe(raw);
    expect(calls).toBe(1);
    expect(toSchema30({ "x-json-schema": () => raw })).toBe(raw);
  });

  it("merges an allOf member that only adds keywords, and unescapes a slash", () => {
    expect(
      toSchema30({ type: "string", minLength: 2, allOf: [{ maxLength: 35, "x-maxBytes": 35 }] }),
    ).toEqual({ type: "string", minLength: 2, maxLength: 35, "x-maxBytes": 35 });
    expect(toSchema30({ type: "string", pattern: "^\\/" })).toEqual({
      type: "string",
      pattern: "^/",
    });
  });
});

describe("contractDocument", () => {
  const document = contractDocument();
  const paths = Predicate.isObject(document["paths"]) ? document["paths"] : {};
  const operations = Arr.flatMap(Record.values(paths), (item) =>
    Predicate.isObject(item) ? Record.values(item) : [],
  );
  const operationIds = Arr.flatMap(operations, (operation) =>
    Predicate.isObject(operation) && Predicate.isString(operation["operationId"])
      ? [operation["operationId"]]
      : [],
  );

  it("is OpenAPI 3.0.3 with the info of the contract", () => {
    expect(document["openapi"]).toBe("3.0.3");
    expect(document["info"]).toMatchObject({ title: "IsAgentReady API", version: "1.0.0" });
    expect(document["servers"]).toEqual([
      { url: "https://isagentready.com", description: "Production" },
    ]);
  });

  it.effect(
    "marks no property writeOnly, so a generated client can read every field the API returns",
    () =>
      Effect.gen(function* () {
        // A writeOnly property is only reachable from the request side, so a
        // generated client drops it from its response types. management_token and
        // webhook_secret are returned by the monitoring handlers (#205).
        const serialized = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
          document,
        );
        expect(serialized).not.toContain('"writeOnly"');
      }),
  );

  it("has each path of the contract and the cancel endpoint, and no health check", () => {
    expect(Record.keys(paths)).toHaveLength(35);
    expect(paths).toHaveProperty(["/api/v1/scans/{id}/cancel"]);
    expect(paths).not.toHaveProperty(["/health"]);
  });

  it("gives each operation one unique operationId", () => {
    expect(operationIds).toHaveLength(37);
    expect(new Set(operationIds).size).toBe(operationIds.length);
  });

  it("states the bearer scheme of the monitoring API", () => {
    expect(document["components"]).toMatchObject({
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          "x-token-pattern": "^iar_mon_[A-Za-z0-9_-]{43}$",
        },
      },
    });
  });

  it("documents 503 with Retry-After on POST /api/v1/scan", () => {
    expect(paths).toMatchObject({
      "/api/v1/scan": {
        post: {
          responses: {
            "503": {
              headers: {
                "Retry-After": {
                  schema: { type: "integer", minimum: 1 },
                },
              },
            },
          },
        },
      },
    });
  });
});

describe("the differences of oasdiff", () => {
  const tree = {
    paths: {
      added: ["/new"],
      modified: {
        "/a": { operations: { modified: { GET: { summary: { from: "x", to: "y" } } } } },
      },
    },
  };

  it("flattens the diff tree to one entry per leaf", () => {
    expect(differences(tree)).toEqual([
      { difference: "paths > added", value: ["/new"] },
      { difference: "paths > /a > operations > GET > summary", value: { from: "x", to: "y" } },
    ]);
  });

  it("reports a difference that the list does not accept, and a stale entry", () => {
    const result = compareDifferences(differences(tree), [
      { difference: "paths > added", value: ["/new"], reason: "new" },
      { difference: "paths > removed", value: ["/old"], reason: "gone" },
    ]);
    expect(result.unexpected).toEqual([
      'paths > /a > operations > GET > summary = {"from":"x","to":"y"}',
    ]);
    expect(result.stale).toEqual(['paths > removed = ["/old"]']);
  });
});

describe("hoistSharedParameters", () => {
  const siteId = {
    name: "site_id",
    in: "path",
    required: true,
    schema: { type: "string", format: "uuid" },
  };

  it("moves a parameter that each operation of a path shares to the path item", () => {
    expect(
      hoistSharedParameters({
        get: { parameters: [siteId], responses: {} },
        delete: { parameters: [siteId, { name: "x", in: "query" }], responses: {} },
      }),
    ).toEqual({
      parameters: [siteId],
      get: { responses: {} },
      delete: { parameters: [{ name: "x", in: "query" }], responses: {} },
    });
  });

  it("keeps the parameters of a path with one operation", () => {
    const item = { get: { parameters: [siteId], responses: {} } };
    expect(hoistSharedParameters(item)).toBe(item);
  });

  it("states site_id of /api/v1/monitoring/sites/{site_id} once, with its schema", () => {
    const paths = contractDocument()["paths"];
    expect(paths).toMatchObject({
      "/api/v1/monitoring/sites/{site_id}": { parameters: [siteId] },
    });
  });
});

it.effect("preserves the crawler identity on the wire for new and converted metrics", () =>
  Effect.gen(function* () {
    for (const crawler_identity of ["oai_searchbot", null]) {
      const row = {
        date: "2026-07-01",
        metric_key: "claimed_crawler_requests",
        product: "search",
        crawler_identity,
        evidence_kind: "claimed_historical",
        value: 1,
      } as const;
      expect(yield* Schema.encodeEffect(OutcomeDailyMetric)(row)).toEqual(row);
    }
  }),
);
