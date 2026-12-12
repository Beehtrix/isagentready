import * as Schema from "effect/Schema";
import { open, OpenObject } from "../jsonSchema.ts";
import { ProfileApplicabilityShape2 } from "./Scans.ts";

export const MonitoringChannel = open(
  Schema.Struct({
    id: Schema.String.annotate({ format: "uuid" }),
    kind: Schema.Literals(["email", "webhook"]),
    status: Schema.Literals(["pending", "verified", "disabled"]),
    target: Schema.String.annotate({ description: "Masked destination" }),
    verified_at: Schema.NullOr(Schema.String).annotate({ format: "date-time" }),
  }),
).annotate({ identifier: "MonitoringChannel" });

export const MonitoringSite = open(
  Schema.Struct({
    id: Schema.String.annotate({ format: "uuid" }),
    domain: Schema.String,
    status: Schema.Literals(["pending", "verified", "paused", "ownership_lost"]),
    schedule: Schema.NullOr(Schema.Literals(["daily", "weekly"])),
    next_run_at: Schema.NullOr(Schema.String).annotate({ format: "date-time" }),
    current_policy_version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    locale: Schema.Literals(["en", "nl"]),
    ownership_expires_at: Schema.NullOr(Schema.String).annotate({ format: "date-time" }),
    channels: Schema.Array(MonitoringChannel),
  }),
).annotate({ identifier: "MonitoringSite" });

export const MonitoringClaimResponse = open(
  Schema.Struct({
    site: MonitoringSite,
    management_token: Schema.String,
    proof_url: Schema.String.annotate({ format: "uri" }),
    challenge: Schema.String,
  }),
).annotate({ identifier: "MonitoringClaimResponse" });

export const MonitoringVerifyResponse = open(
  Schema.Struct({
    status: Schema.Literal("verification_queued"),
  }),
).annotate({ identifier: "MonitoringVerifyResponse" });

export const MonitoringRecoveryResponse = open(
  Schema.Struct({
    status: Schema.Literal("recovery_requested"),
  }),
).annotate({ identifier: "MonitoringRecoveryResponse" });

export const MonitoringSiteUpdateInput = open(
  Schema.Struct({
    status: Schema.optionalKey(Schema.Literals(["verified", "paused"])),
    schedule: Schema.optionalKey(Schema.Literals(["daily", "weekly"])),
    locale: Schema.optionalKey(Schema.Literals(["en", "nl"])),
  }),
).annotate({ identifier: "MonitoringSiteUpdateInput" });

export const MonitoringPolicyInput = open(
  Schema.Struct({
    request_id: Schema.String.annotate({ format: "uuid" }),
    schema_version: Schema.Literal("1"),
    profile: ProfileApplicabilityShape2,
    baseline_scan_id: Schema.String.annotate({ format: "uuid" }),
    required_checks: Schema.Array(
      open(
        Schema.Struct({
          id: Schema.String,
          minimum_status: Schema.Literals(["fail", "partial", "pass"]),
        }),
      ),
    ),
    exceptions: Schema.optionalKey(
      Schema.Array(
        open(
          Schema.Struct({
            checkpoint_id: Schema.String,
            reason: Schema.String,
            expires_at: Schema.String.annotate({ format: "date-time" }),
          }),
        ),
      ),
    ),
  }),
).annotate({ identifier: "MonitoringPolicyInput" });

export const MonitoringPolicy = open(
  Schema.Struct({
    id: Schema.String.annotate({ format: "uuid" }),
    version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    schema_version: Schema.String,
    methodology_version: Schema.String,
    profile: Schema.String,
    baseline_scan_id: Schema.String.annotate({ format: "uuid" }),
    required_checks: Schema.Array(OpenObject),
    exceptions: Schema.Array(OpenObject),
    created_at: Schema.String.annotate({ format: "date-time" }),
  }),
).annotate({ identifier: "MonitoringPolicy" });

export const MonitoringRun = open(
  Schema.Struct({
    id: Schema.String.annotate({ format: "uuid" }),
    scan_id: Schema.String.annotate({ format: "uuid" }),
    policy_id: Schema.String.annotate({ format: "uuid" }),
    baseline_scan_id: Schema.String.annotate({ format: "uuid" }),
    scheduled_for: Schema.String.annotate({ format: "date-time" }),
    status: Schema.Literals(["awaiting_scan", "evaluated", "scan_failed"]),
    conclusion: Schema.NullOr(Schema.Literals(["success", "failure", "neutral", "error"])),
    severity: Schema.NullOr(Schema.Literals(["none", "info", "warning", "critical"])),
    methodology_changed: Schema.Boolean,
    result: Schema.NullOr(OpenObject).annotate({
      description:
        "A persisted monitoring evaluation. Current and known legacy shapes are documented by MonitoringEvaluation.",
    }),
    evaluated_at: Schema.NullOr(Schema.String).annotate({ format: "date-time" }),
  }),
).annotate({ identifier: "MonitoringRun" });

export const MonitoringHistoryResponse = open(
  Schema.Struct({
    runs: Schema.Array(MonitoringRun),
  }),
).annotate({ identifier: "MonitoringHistoryResponse" });

/** A shape that several schemas of the contract share. */
export const FromShape = Schema.Literals(["missing", "skip", "fail", "partial", "pass"]);

export const MonitoringChange = Schema.Struct({
  checkpoint_id: Schema.String,
  from: FromShape,
  to: FromShape,
}).annotate({ identifier: "MonitoringChange" });

/** A shape that several schemas of the contract share. */
export const ChangesShape = Schema.Array(MonitoringChange);

/** A shape that several schemas of the contract share. */
export const ComparisonShape = Schema.Literals([
  "comparable",
  "methodology_changed",
  "scan_failed",
]);

export const MonitoringViolation = Schema.Struct({
  checkpoint_id: Schema.String,
  minimum_status: Schema.Literals(["fail", "partial", "pass"]),
  current_status: FromShape,
  excepted: Schema.Boolean,
  exception_expires_at: Schema.optionalKey(
    Schema.NullOr(Schema.String).annotate({ format: "date-time" }),
  ),
}).annotate({ identifier: "MonitoringViolation" });

/** A shape that several schemas of the contract share. */
export const ViolationsShape = Schema.Array(MonitoringViolation);

export const MonitoringPolicySummary = Schema.Struct({
  id: Schema.String.annotate({ format: "uuid" }),
  version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  profile: Schema.String,
}).annotate({ identifier: "MonitoringPolicySummary" });

export const MonitoringScanProjection = Schema.Struct({
  scan_id: Schema.String.annotate({ format: "uuid" }),
  methodology_version: Schema.String,
  profile_score: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
}).annotate({ identifier: "MonitoringScanProjection" });

export const MonitoringStandardsUpdate = open(
  Schema.Struct({
    action_required: Schema.Boolean,
    from_version: Schema.NullOr(Schema.String),
    to_version: Schema.String,
    practices: Schema.Array(
      open(
        Schema.Struct({
          checkpoint_id: Schema.String,
          change: Schema.Literals(["introduced", "revised"]),
          name: Schema.String,
          status: Schema.Literals(["pass", "partial", "fail"]),
          why: Schema.NullOr(Schema.String),
          recommendation: Schema.NullOr(Schema.String),
        }),
      ),
    ),
    retired_checkpoint_ids: Schema.Array(Schema.String),
  }),
).annotate({ identifier: "MonitoringStandardsUpdate" });

export const MonitoringStatus = Schema.Struct({
  run_id: Schema.String.annotate({ format: "uuid" }),
  generated_at: Schema.String.annotate({ format: "date-time" }),
  latest_run_at: Schema.String.annotate({ format: "date-time" }),
  next_run_at: Schema.NullOr(Schema.String).annotate({ format: "date-time" }),
  schema_version: Schema.optionalKey(Schema.String),
  site_id: Schema.optionalKey(Schema.String.annotate({ format: "uuid" })),
  policy: Schema.optionalKey(MonitoringPolicySummary),
  baseline: Schema.optionalKey(MonitoringScanProjection),
  current: Schema.optionalKey(MonitoringScanProjection),
  evaluated_at: Schema.optionalKey(Schema.String.annotate({ format: "date-time" })),
  comparison: Schema.optionalKey(ComparisonShape),
  reason: Schema.optionalKey(Schema.Literal("score_unavailable")),
  conclusion: Schema.optionalKey(Schema.Literals(["success", "failure", "neutral", "error"])),
  severity: Schema.optionalKey(Schema.Literals(["none", "info", "warning", "critical"])),
  methodology_changed: Schema.optionalKey(Schema.Boolean),
  profile_delta: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  standards_update: Schema.optionalKey(MonitoringStandardsUpdate),
  changes: Schema.optionalKey(ChangesShape),
  violations: Schema.optionalKey(ViolationsShape),
}).annotate({ identifier: "MonitoringStatus" });

export const MonitoringEvaluationCurrent = Schema.Struct({
  schema_version: Schema.String,
  run_id: Schema.String.annotate({ format: "uuid" }),
  site_id: Schema.String.annotate({ format: "uuid" }),
  policy: MonitoringPolicySummary,
  baseline: MonitoringScanProjection,
  current: MonitoringScanProjection,
  evaluated_at: Schema.String.annotate({ format: "date-time" }),
  comparison: ComparisonShape,
  reason: Schema.optionalKey(Schema.Literal("score_unavailable")),
  conclusion: Schema.Literals(["success", "failure", "neutral", "error"]),
  severity: Schema.Literals(["none", "info", "warning", "critical"]),
  methodology_changed: Schema.Boolean,
  profile_delta: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  standards_update: Schema.optionalKey(MonitoringStandardsUpdate),
  changes: ChangesShape,
  violations: ViolationsShape,
}).annotate({ identifier: "MonitoringEvaluationCurrent" });

export const MonitoringEvaluationLegacy = Schema.Struct({
  schema_version: Schema.String,
  run_id: Schema.String.annotate({ format: "uuid" }),
  conclusion: Schema.Literals(["success", "failure", "neutral", "error"]),
  severity: Schema.Literals(["none", "info", "warning", "critical"]),
  methodology_changed: Schema.Boolean,
}).annotate({ identifier: "MonitoringEvaluationLegacy" });

export const MonitoringEvaluation = Schema.Union([
  MonitoringEvaluationCurrent,
  MonitoringEvaluationLegacy,
])
  .annotate({
    description:
      "Persisted comparison between a monitoring baseline and a current scan. A methodology change is reported as a standards update instead of a site regression.",
    "x-one-of": true,
  })
  .annotate({ identifier: "MonitoringEvaluation" });

export const MonitoringChannelInput = open(
  Schema.Struct({
    request_id: Schema.String.annotate({ format: "uuid" }),
    kind: Schema.Literals(["email", "webhook"]),
    target: Schema.String,
  }),
).annotate({ identifier: "MonitoringChannelInput" });

export const MonitoringChannelResponse = open(
  Schema.Struct({
    channel: MonitoringChannel,
    webhook_secret: Schema.optionalKey(Schema.String),
  }),
).annotate({ identifier: "MonitoringChannelResponse" });
