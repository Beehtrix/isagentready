import * as Cloudflare from "@alchemy.run/cloudflare";
import { Scanning } from "@isagentready/db/Scanning";
import { SCAN_RUNNER_SLOTS } from "@isagentready/scan-runner";
import { AUDIT_RUNNER_MAX_INSTANCES } from "@isagentready/scan-runner/audit";
import type { CloudflareBeacon, CloudflareExecutionContext } from "@fallow-cli/beacon/cloudflare";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Config from "effect/Config";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Str from "effect/String";
import { frame } from "./http/frame/frame.ts";
import { routePath } from "./http/frame/routePath.ts";
import { INTERNAL_SECRET_HEADER, internalAllowed } from "./http/frame/internal.ts";
import { workerRouterConfig, workerRoutes } from "./http/routes.ts";
import { ApiRateLimit } from "./http/handlers/scanHandlers.ts";
import { backfillRankingHeadlines } from "./scans/backfill.ts";
import { cleanupScans, defaultCleanupSettings } from "./scans/cleanup.ts";
import type { InitiationSettings } from "./scans/initiation.ts";
import { defaultPipelineSettings, type PipelineSettings } from "./scans/pipeline.ts";
import type { ReportSettings } from "./rendering/reportPipeline.ts";
import { terminalUpdate } from "./scans/progressState.ts";
import { defaultScanLimits } from "./scans/quota.ts";
import { progressPathScanId, ScanProgressHubLive } from "./ScanProgressHub.ts";
import { ScanAdmissionQueueLive } from "./ScanAdmissionQueue.ts";
import { ScanQuotaCounterLive } from "./ScanQuotaCounter.ts";
import { RenderGateLive } from "./RenderGate.ts";
import { renderRoutes } from "./RenderRoutes.ts";
import {
  bindRendering,
  bindReportWorkflow,
  pdfServicesLayer,
  reportSettingsConfig,
  reportWorkflowLive,
} from "./RenderServices.ts";
import { bindMonitoring, monitoringLayers } from "./MonitoringServices.ts";
import { MonitoringSiteClockLive, monitoringPagesRuntime } from "./MonitoringPagesRuntime.ts";
import { benchmarksOutcomesRuntime } from "./BenchmarksOutcomesRuntime.ts";
import { LeadMailOutbox, LeadMailOutboxLive, reportMailerLayer } from "./LeadMailOutbox.ts";
import { leadMailWorkflowLive } from "./LeadMailServices.ts";
import { monitoringWebRoutes } from "./monitoringWeb/routes.ts";
import { monitoringTestHooks, monitoringTestRoutes } from "./monitoringWeb/testHooks.ts";
import { LeadActions, leadActions } from "./reportMail/actions.ts";
import { leadLinksConfig } from "./reportMail/config.ts";
import { outboundRequestLayer, outboundTransportFor } from "./outbound/transport.ts";
import { OutboundRunnerHostLive } from "./OutboundRunnerHost.ts";
import {
  bindOutboundRunner,
  outboundGatewayLayer,
  outboundTestRouteLayers,
} from "./OutboundServices.ts";
import { ScanRunnerHostLive } from "./ScanRunnerHost.ts";
import {
  apiServicesLayer,
  bindScanStorage,
  bindScanWorkflow,
  requestQuotaLayer,
} from "./ScanServices.ts";
import { scanWorkflowLive } from "./ScanWorkflowLive.ts";
import { auditWorkflowLive } from "./AuditWorkflowLive.ts";
import { AuditRunnerHostLive } from "./AuditRunnerHost.ts";
import { bindAuditWorkflow, bindSiteAudits, siteAuditServicesLayer } from "./SiteAuditServices.ts";
import { rescueAudits } from "./siteAudits/cron.ts";
import { defaultStepLimits } from "./siteAudits/engine.ts";
import { siteAuditRoutes } from "./siteAudits/routes.ts";
import { readSiteAuditConfig, siteAuditSettings } from "./siteAudits/settings.ts";
import { WEBHOOK_PATH, webhookResponse } from "./siteAudits/webhook.ts";
import {
  AuditPipelineConfig,
  type AuditPipelineSettings,
  defaultAuditPipelineSettings,
} from "./siteAudits/workflow.ts";
import { siteAuditTestConfig, testRoutesConfig } from "./config/testLane.ts";
import { ToolQuotaLimits } from "./tools/quota.ts";
import { searchIndexing } from "./config/indexing.ts";
import { apiCoverageBeacon, readApiCoverageSettings } from "./config/apiCoverage.ts";
import {
  FallowCoverageRelay,
  FallowCoverageRelayLive,
  relayNamespace,
} from "./FallowCoverageRelay.ts";
import { indexedResponse } from "./http/frame/indexed.ts";
import { RequestLimits, requestLimits } from "./http/frame/rateLimit.ts";
import { ToolRunLeaseLive } from "./ToolRunLease.ts";
import { ToolRunnerHostLive } from "./ToolRunnerHost.ts";
import {
  bindToolRunner,
  toolQuotaLimits,
  toolRunLimits,
  toolRunLeasesLayer,
  toolRunnerGatewayLayer,
} from "./ToolServices.ts";

/**
 * The scan deadline in milliseconds. The stack lane sets a short deadline to
 * test the hard stop. Production uses the default of 150 seconds.
 */
const deadlineConfig = Config.Int("SCAN_DEADLINE_MS").pipe(
  Config.withDefault(defaultPipelineSettings.deadlineMs),
);

/** The wait before the next try when no container is ready. The stack lane shortens it. */
const notReadyDelayConfig = Config.Int("SCAN_NOT_READY_DELAY_MS").pipe(
  Config.withDefault(defaultPipelineSettings.notReadyDelayMs),
);

/**
 * The scans that run at the same time: the slots of the scanner queue. The
 * default and the maximum is the slot count of the runner. The stack lane sets 1 to test the queue.
 */
const capacityConfig = Config.Int("SCAN_RUNNER_CAPACITY").pipe(
  Config.withDefault(SCAN_RUNNER_SLOTS),
);

/** The wait between two questions of a queued scan. The stack lane shortens it. */
const queuePollConfig = Config.Int("SCAN_QUEUE_POLL_MS").pipe(
  Config.withDefault(defaultPipelineSettings.queuePollMs),
);

/** The hourly scan quota per client address. The stack lane lowers it to test the limit. */
const ipLimitConfig = Config.Int("SCAN_LIMIT_PER_IP_PER_HOUR").pipe(
  Config.withDefault(defaultScanLimits.scansPerIpPerHour),
);

/**
 * The hourly limit of the `api` request bucket per client address. A preview stage raises it for
 * its shadow scans (docs/architecture/shadow-period.md). Production uses the default of 100.
 */
const apiRequestLimitConfig = Config.Int("API_REQUESTS_PER_IP_PER_HOUR").pipe(
  Config.withDefault(requestLimits.api),
);

/**
 * The audit settings that a test lane shortens: the hard stop of a step,
 * the waits, and the pause between two page scans of one site.
 */
const auditPipelineConfig = Effect.gen(function* () {
  const stepDeadline = yield* Config.option(Config.Int("AUDIT_STEP_DEADLINE_MS"));
  const minInterval = yield* Config.Int("AUDIT_MIN_INTERVAL_MS").pipe(
    Config.withDefault(defaultStepLimits.minIntervalMs),
  );
  const limits = Option.match(stepDeadline, {
    onNone: () => ({ ...defaultStepLimits, minIntervalMs: minInterval }),
    onSome: (deadline) => ({
      pageDeadlineMs: deadline,
      prepareDeadlineMs: deadline,
      minIntervalMs: minInterval,
    }),
  });
  // The audits at the same time: the slots of the audit queue, at most the audit runner instances.
  const capacity = yield* Config.Int("AUDIT_CAPACITY").pipe(
    Config.withDefault(defaultAuditPipelineSettings.capacity),
  );
  const settings: AuditPipelineSettings = {
    ...defaultAuditPipelineSettings,
    capacity: Math.max(1, Math.min(capacity, AUDIT_RUNNER_MAX_INSTANCES)),
    limits,
    queuePollMs: yield* Config.Int("AUDIT_QUEUE_POLL_MS").pipe(
      Config.withDefault(defaultAuditPipelineSettings.queuePollMs),
    ),
    notReadyDelayMs: yield* Config.Int("AUDIT_NOT_READY_DELAY_MS").pipe(
      Config.withDefault(defaultAuditPipelineSettings.notReadyDelayMs),
    ),
  };
  return settings;
});

/** A burst limit per client address on the endpoints that start work: 20 calls a minute. */
const BURST_LIMIT = { namespaceId: 6301, simple: { limit: 20, period: 60 } } as const;

/** The services that the Worker init needs: the Durable Objects, the workflow and the cron. */
const workerServices = (
  settings: PipelineSettings,
  reports: ReportSettings,
  audits: AuditPipelineSettings,
) =>
  Layer.mergeAll(
    scanWorkflowLive(settings).pipe(Layer.provideMerge(Cloudflare.Workflows.NativeEngine)),
    reportWorkflowLive(reports).pipe(Layer.provideMerge(Cloudflare.Workflows.NativeEngine)),
    auditWorkflowLive(audits).pipe(Layer.provideMerge(Cloudflare.Workflows.NativeEngine)),
    SecureRandom.layerWebCrypto,
    Cloudflare.Workers.CronEventSourceLive,
    Cloudflare.Queues.EventSourceLive,
    Cloudflare.Workers.RateLimitBinding,
  ).pipe(
    Layer.provideMerge(LeadMailOutboxLive),
    Layer.provideMerge(
      leadMailWorkflowLive.pipe(Layer.provideMerge(Cloudflare.Workflows.NativeEngine)),
    ),
    Layer.provideMerge(ScanRunnerHostLive),
    Layer.provideMerge(AuditRunnerHostLive),
    Layer.provideMerge(ToolRunnerHostLive),
    Layer.provideMerge(OutboundRunnerHostLive),
    Layer.provideMerge(ToolRunLeaseLive),
    Layer.provideMerge(ScanProgressHubLive),
    Layer.provideMerge(ScanQuotaCounterLive),
    Layer.provideMerge(ScanAdmissionQueueLive),
    Layer.provideMerge(RenderGateLive),
    Layer.provideMerge(FallowCoverageRelayLive),
    Layer.provideMerge(Cloudflare.Workers.BrowserBinding),
    Layer.provideMerge(Cloudflare.D1.QueryDatabaseBinding),
    Layer.provideMerge(Cloudflare.R2.ReadWriteBucketBinding),
    Layer.provideMerge(MonitoringSiteClockLive),
    Layer.provideMerge(Cloudflare.Queues.WriteQueueBinding),
  );

/** The answer of the router to an unknown path outside `/api`. */
const INTERNAL_NOT_FOUND = HttpServerResponse.text("Not Found", {
  status: 404,
  contentType: "text/plain; charset=utf-8",
});

const UPGRADE_REQUIRED = HttpServerResponse.text("Expected a WebSocket upgrade", { status: 426 });

/**
 * The init of the API Worker: the scan API, the scan workflow, the Durable
 * Objects of the scan pipeline, the cron sweep, the internal endpoints of the
 * free tools with their runner host, and the outbound host for requests to
 * destinations that a user supplies. `worker.ts` gives it to Alchemy.
 */
export const apiRuntime = Effect.gen(function* () {
  const settings: PipelineSettings = {
    ...defaultPipelineSettings,
    deadlineMs: yield* deadlineConfig,
    notReadyDelayMs: yield* notReadyDelayConfig,
    capacity: Math.min(yield* capacityConfig, SCAN_RUNNER_SLOTS),
    queuePollMs: yield* queuePollConfig,
  };
  const ipLimit = yield* ipLimitConfig;
  const limits = { ...requestLimits, api: yield* apiRequestLimitConfig };
  const auditPipelineSettings = yield* auditPipelineConfig;
  const auditSettings = yield* siteAuditSettings(yield* readSiteAuditConfig);
  const auditTest = yield* siteAuditTestConfig;
  const monitoringHooks = yield* monitoringTestHooks;
  // The shared secret of the internal endpoints. Without it no internal request passes.
  const internalSecret = Option.getOrNull(
    yield* Config.option(Config.Redacted("INTERNAL_API_SECRET")),
  );
  const reports = yield* reportSettingsConfig;
  const toolLimits = yield* toolRunLimits;
  const quotaLimits = yield* toolQuotaLimits;
  const testRoutes = yield* testRoutesConfig;
  const coverageSettings = yield* readApiCoverageSettings;
  // Each stage except production marks each response for search engines (`config/indexing.ts`).
  const indexed = indexedResponse(
    searchIndexing(
      yield* Config.String("ISAGENTREADY_ENV").pipe(Config.withDefault("development")),
    ),
  );
  return yield* Effect.gen(function* () {
    const bindings = yield* bindScanStorage;
    // Binds the relay namespace. The beacon uses its native binding (`FallowCoverageRelay.ts`).
    yield* FallowCoverageRelay;
    const beacon = apiCoverageBeacon(coverageSettings, yield* relayNamespace);
    /** Runs one beacon call and gives its network work to `waitUntil`. */
    const scheduleCoverage = (
      drive: (active: CloudflareBeacon, context: CloudflareExecutionContext) => void,
    ): Effect.Effect<void, never, RuntimeContext> =>
      Effect.suspend(() => {
        if (beacon === null) {
          return Effect.void;
        }
        const pending: Array<Promise<unknown>> = [];
        drive(beacon, {
          waitUntil: (promise) => {
            pending.push(promise);
          },
        });
        return pending.length === 0
          ? Effect.void
          : Cloudflare.waitUntil(
              Effect.forEach(
                pending,
                (promise) => Effect.tryPromise(() => promise).pipe(Effect.ignore),
                { concurrency: "unbounded" },
              ),
            ).pipe(Effect.catchDefect(() => Effect.void));
      });
    const recordCoverage = scheduleCoverage((active, context) => active.recordRequest(context));
    const flushCoverage = scheduleCoverage((active, context) => {
      // `flush` gives its own work to `waitUntil`, so the returned promise is not needed.
      void active.flush(context);
    });
    const services = Layer.merge(
      apiServicesLayer(bindings, yield* bindScanWorkflow),
      reportMailerLayer(yield* LeadMailOutbox),
    );
    const burst = yield* Cloudflare.RateLimit("ScanApiBurst", BURST_LIMIT);
    const rateLimit = Layer.effect(
      ApiRateLimit,
      Effect.map(Effect.context<RuntimeContext>(), (context) =>
        ApiRateLimit.of({
          allow: (key) =>
            burst.limit({ key }).pipe(
              Effect.map((outcome) => outcome.success),
              // The binding is a guard, not the quota. When it fails, the quota still applies.
              Effect.orElseSucceed(() => true),
              Effect.provideContext(context),
            ),
        }),
      ),
    );
    const toolBindings = yield* bindToolRunner;
    const monitoring = yield* bindMonitoring;
    const outboundBindings = yield* bindOutboundRunner;
    const outboundGateway = outboundGatewayLayer(outboundBindings);
    const reportWorkflow = yield* bindReportWorkflow;
    const links = yield* Effect.option(leadLinksConfig);
    const requestServices = Layer.mergeAll(
      Layer.effect(
        LeadActions,
        Effect.map(Effect.context<RuntimeContext>(), (runtime) =>
          leadActions(links, (requestId) =>
            reportWorkflow.start({ requestId }).pipe(
              Effect.as(true),
              Effect.catchCause(() => Effect.succeed(false)),
              Effect.provideContext(runtime),
            ),
          ),
        ),
      ),
      toolRunnerGatewayLayer(toolBindings, toolLimits),
      monitoringLayers(monitoring).runtime,
      outboundRequestLayer(outboundGateway),
      toolRunLeasesLayer(toolBindings),
      Layer.succeed(ToolQuotaLimits, quotaLimits),
    ).pipe(Layer.provideMerge(Layer.merge(services, rateLimit)));
    const auditServices = siteAuditServicesLayer({
      scan: bindings,
      audits: yield* bindSiteAudits,
      workflow: yield* bindAuditWorkflow,
      settings: auditSettings,
      test: auditTest,
      quota: requestQuotaLayer(bindings),
      pipeline: auditPipelineSettings,
    });
    const initiation: InitiationSettings = {
      limits: { ...defaultScanLimits, scansPerIpPerHour: ipLimit },
      startGraceMs: defaultCleanupSettings.repairAfterMs,
    };

    // The runtime of monitoring needs its secrets. Without them the Worker serves the rest.
    const monitoringPages = Result.isSuccess(monitoring.settings.secrets)
      ? Option.some(
          yield* monitoringPagesRuntime({
            monitoring,
            scanServices: services,
            limits: initiation.limits,
            initiation,
            transport: (purpose) =>
              outboundTransportFor(purpose).pipe(Layer.provide(outboundGateway)),
          }),
        )
      : Option.none();
    if (Option.isNone(monitoringPages)) {
      yield* Effect.logWarning("Monitoring runtime is off: its secrets are missing or bad");
    }

    const benchmarksOutcomes = yield* benchmarksOutcomesRuntime({
      storage: bindings,
      scanServices: services,
      initiation,
      crawlerSourcesTransport: outboundTransportFor("crawler_sources").pipe(
        Layer.provide(outboundGateway),
      ),
      testRoutesEnabled: testRoutes.seedScans,
    });

    yield* Cloudflare.Workers.cron("* * * * *", () =>
      cleanupScans(defaultCleanupSettings).pipe(
        Effect.provide(services),
        Effect.catchCause((cause) =>
          Effect.logError("Scan cleanup failed").pipe(Effect.annotateLogs({ cause })),
        ),
        Effect.ensuring(flushCoverage),
      ),
    );

    yield* Cloudflare.Workers.cron("*/10 * * * *", () =>
      backfillRankingHeadlines().pipe(
        Effect.asVoid,
        Effect.provide(services),
        Effect.catchCause((cause) =>
          Effect.logError("Ranking backfill failed").pipe(Effect.annotateLogs({ cause })),
        ),
        Effect.ensuring(flushCoverage),
      ),
    );

    // The stale-audit check (`Lifeline` for the `audits` queue).
    yield* Cloudflare.Workers.cron("*/5 * * * *", () =>
      rescueAudits.pipe(
        Effect.provideService(AuditPipelineConfig, auditPipelineSettings),
        Effect.provide(auditServices),
        Effect.catchCause((cause) =>
          Effect.logError("Audit sweep failed").pipe(Effect.annotateLogs({ cause })),
        ),
        Effect.ensuring(flushCoverage),
      ),
    );

    /** The WebSocket of the live progress. Only an existing scan gets a socket. */
    const progressSocket = HttpRouter.add(
      "GET",
      "/api/v1/scans/:id/progress",
      (request: HttpServerRequest.HttpServerRequest) =>
        Effect.gen(function* () {
          if (Str.toLowerCase(request.headers["upgrade"] ?? "") !== "websocket") {
            return UPGRADE_REQUIRED;
          }
          const url = HttpServerRequest.toURL(request);
          const scanId = Option.flatMap(url, (parsed) => progressPathScanId(parsed.pathname));
          if (Option.isNone(scanId)) {
            return HttpServerResponse.text("Not found", { status: 404 });
          }
          const limiter = yield* ApiRateLimit;
          if (
            !(yield* limiter.allow(`progress:${request.headers["cf-connecting-ip"] ?? "unknown"}`))
          ) {
            return HttpServerResponse.text("Too many requests", { status: 429 });
          }
          const scanning = yield* Scanning;
          const scan = yield* scanning.getScan(scanId.value);
          if (Option.isNone(scan)) {
            return HttpServerResponse.text("Not found", { status: 404 });
          }
          const hub = bindings.hubs.getByName(scanId.value);
          const terminal = terminalUpdate(scan.value);
          if (terminal !== undefined) {
            yield* hub.publish(scanId.value, terminal);
          }
          return yield* hub.fetch(request);
        }).pipe(Effect.provide(requestServices), Effect.orDie),
    );

    const renderBindings = yield* bindRendering;
    const rendering = renderRoutes(renderBindings, reports, reportWorkflow);
    const app = Layer.mergeAll(
      workerRoutes(initiation, testRoutes),
      progressSocket,
      rendering,
      ...outboundTestRouteLayers(outboundBindings),
      siteAuditRoutes(Layer.merge(auditServices, pdfServicesLayer(renderBindings, reports))),
      Option.match(monitoringPages, {
        onNone: () => Layer.empty,
        onSome: (pages) => monitoringWebRoutes(Layer.orDie(pages.pageServices)),
      }),
      Option.match(monitoringPages, {
        onNone: () => Layer.empty,
        onSome: (pages) => monitoringTestRoutes(pages.hookServices, monitoringHooks),
      }),
      benchmarksOutcomes.testRoutes,
    ).pipe(
      Layer.provide([HttpPlatform.layer, Etag.layer]),
      HttpRouter.toHttpEffect,
      Effect.provideService(HttpRouter.RouterConfig, workerRouterConfig),
    );
    // The Stripe webhook needs the raw body: it is answered before the frame reads anything.
    const webhook = webhookResponse.pipe(Effect.provide(auditServices));
    return {
      fetch: Effect.map(app, (httpApp) =>
        Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
          const path = Option.match(HttpServerRequest.toURL(request), {
            onNone: () => request.url,
            onSome: (url) => url.pathname,
          });
          if (path === WEBHOOK_PATH) {
            return Effect.map(webhook, indexed);
          }
          return internalAllowed(
            routePath(path),
            request.headers[INTERNAL_SECRET_HEADER],
            internalSecret,
          )
            ? frame(httpApp).pipe(
                Effect.provide(requestServices),
                Effect.provideService(RequestLimits, limits),
                Effect.map(indexed),
              )
            : Effect.succeed(indexed(INTERNAL_NOT_FOUND));
        }).pipe(Effect.ensuring(recordCoverage)),
      ),
    };
  }).pipe(Effect.provide(workerServices(settings, reports, auditPipelineSettings)));
});
