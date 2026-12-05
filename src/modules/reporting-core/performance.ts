import { Prisma } from "@prisma/client";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { AppUser } from "../../types/app-user";
import { freshAnalyticsRead } from "../analytics-core/application/analyticsScope";
import { reportingAuthority } from "./authority";
import { verifiedDeliveriesFrom } from "./delivery";
import {
  localDate,
  startOfDate,
  validateTimezone,
  reportingError,
} from "./time";

/** UTC-valued timestamp(3) columns must be attached to UTC before local calendar conversion. */
export function performanceEventDate(
  timezone: string,
  timestamp: Prisma.Sql = Prisma.sql`e.at`,
) {
  return Prisma.sql`((${timestamp} AT TIME ZONE 'UTC') AT TIME ZONE ${timezone})`;
}

export const PERFORMANCE_DEFINITION = "performance.v1";
export const metrics = [
  "created",
  "delivered",
  "requested_returns",
  "delivery_duration",
] as const;
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(
    (v) =>
      Number.isFinite(Date.parse(v)) &&
      new Date(v).toISOString().slice(0, 10) === v,
  );
export const performanceInput = z
  .object({
    from: date.optional(),
    to: date.optional(),
    timezone: z.string().max(80).optional(),
    grouping: z.enum(["daily", "weekly"]).default("daily"),
    metric: z.enum(metrics).optional(),
    search: z.string().trim().max(100).default(""),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().max(2048).optional(),
  })
  .strict();
type Input = z.infer<typeof performanceInput>;
const returnProvenance = Prisma.sql`t."actorId" IS NOT NULL AND t."reasonCode" IS NOT NULL AND t."orderLegId" IS NULL AND t."parcelId" IS NULL`;
export function performanceInterval(
  from: string,
  to: string,
  timezone: string,
) {
  const days = (Date.parse(to) - Date.parse(from)) / 86400000 + 1;
  if (!Number.isInteger(days) || days < 1 || days > 90)
    throw reportingError("Choose 1–90 calendar days");
  const next = new Date(Date.parse(to) + 86400000).toISOString().slice(0, 10);
  return {
    from,
    to,
    days,
    start: startOfDate(from, timezone),
    end: startOfDate(next, timezone),
  };
}
export function exactReportCount(value: unknown) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0)
    throw reportingError("Reporting count unavailable", 503);
  return n;
}
function cursorKey() {
  const key = process.env.JWT_SECRET;
  if (!key) throw reportingError("Reporting unavailable", 503);
  return key;
}
export function encodePerformanceCursor(basis: string, id: string) {
  const body = Buffer.from(JSON.stringify({ basis, id })).toString("base64url");
  return (
    body +
    "." +
    createHmac("sha256", cursorKey()).update(body).digest("base64url")
  );
}
export function decodePerformanceCursor(cursor: string, basis: string): string {
  try {
    const [body, sig, ...extra] = cursor.split(".");
    const expected = createHmac("sha256", cursorKey()).update(body).digest();
    const supplied = Buffer.from(sig, "base64url");
    if (
      extra.length ||
      expected.length !== supplied.length ||
      !timingSafeEqual(expected, supplied)
    )
      throw Error();
    const decoded = JSON.parse(Buffer.from(body, "base64url").toString());
    if (
      decoded.basis !== basis ||
      !z.string().uuid().safeParse(decoded.id).success
    )
      throw Error();
    return decoded.id;
  } catch {
    throw reportingError("List context changed or cursor invalid; start again");
  }
}

/** Shared exact event basis. Each metric is at most one row/order; independent throughput, not a funnel. */
export function performanceBasis(
  scope: Prisma.Sql,
  start: Date,
  end: Date,
  asOf: Date,
  selected: readonly (typeof metrics)[number][] = metrics,
) {
  const branches: Prisma.Sql[] = [];
  if (selected.includes("created"))
    branches.push(
      Prisma.sql`SELECT o.id,o."orderNumber",o.status::text status,o."createdAt",'created' metric,o."createdAt" at,NULL::double precision duration_seconds FROM scoped o WHERE o."createdAt">=${start} AND o."createdAt"<${end} AND o."createdAt"<=${asOf}`,
    );
  if (selected.includes("delivered"))
    branches.push(
      Prisma.sql`SELECT o.id,o."orderNumber",o.status::text status,o."createdAt",'delivered' metric,d.period_at at,NULL::double precision duration_seconds FROM scoped o JOIN delivery d ON d."orderId"=o.id WHERE d.period_at IS NOT NULL`,
    );
  if (selected.includes("requested_returns"))
    branches.push(
      Prisma.sql`SELECT o.id,o."orderNumber",o.status::text status,o."createdAt",'requested_returns' metric,r.at,NULL::double precision duration_seconds FROM scoped o JOIN returns r ON r."orderId"=o.id`,
    );
  if (selected.includes("delivery_duration"))
    branches.push(
      Prisma.sql`SELECT o.id,o."orderNumber",o.status::text status,o."createdAt",'delivery_duration' metric,d.first_at at,extract(epoch FROM (d.first_at-o."createdAt"))::double precision duration_seconds FROM scoped o JOIN delivery d ON d."orderId"=o.id WHERE d.first_at>=${start} AND d.first_at<${end} AND d.first_at>=o."createdAt"`,
    );
  if (!branches.length) throw reportingError("Choose a metric");
  return Prisma.sql`WITH scoped AS (SELECT o.id,o."orderNumber",o.status,o."createdAt",o."tenantId",o."ownerOrgId" FROM "Order" o WHERE ${scope}),
    verified AS (SELECT c."orderId",c."createdAt" at ${verifiedDeliveriesFrom()}),
    delivery AS (SELECT "orderId",min(at) FILTER(WHERE at>=${start} AND at<${end} AND at<=${asOf}) period_at,
      min(at) FILTER(WHERE at<=${asOf}) first_at FROM verified GROUP BY "orderId"),
    returns AS (SELECT t."orderId",min(t.timestamp) at FROM "Tracking" t JOIN scoped o ON o.id=t."orderId"
      WHERE t.status='return_in_progress' AND ${returnProvenance}
        AND t.timestamp>=${start} AND t.timestamp<${end} AND t.timestamp<=${asOf}
      GROUP BY t."orderId"),
    events AS (${Prisma.join(branches, " UNION ALL ")})`;
}

export async function readPerformance(
  requested: AppUser,
  raw: unknown,
  section: "summary" | "throughput" | "list",
) {
  const input: Input = performanceInput.parse(raw);
  if (input.timezone) validateTimezone(input.timezone);
  if (section === "list" && !input.metric)
    throw reportingError("Choose a metric");
  if (section !== "list" && (input.metric || input.cursor || input.search))
    throw reportingError("Unsupported section filters");
  return (
    await freshAnalyticsRead(async (db) => {
      await db.$executeRaw`SET LOCAL TIME ZONE 'UTC'`;
      const { actor, where, sql } = await reportingAuthority(db, requested);
      const entity = await db.financeLegalEntity.findFirst({
        where: {
          tenantId: actor.tenantId,
          companyId: actor.companyId,
          isActive: true,
        },
        select: { timezone: true },
      });
      if (!entity && !input.timezone)
        throw Object.assign(
          reportingError("Select an IANA reporting timezone"),
          { timezoneRequired: true },
        );
      const timezone = validateTimezone(entity?.timezone ?? input.timezone),
        asOf = new Date();
      if (!!input.from !== !!input.to)
        throw reportingError("Choose both range dates");
      const to = input.to ?? localDate(asOf, timezone),
        from =
          input.from ??
          new Date(Date.parse(to) - 6 * 86400000).toISOString().slice(0, 10);
      const interval = performanceInterval(from, to, timezone);
      if (to > localDate(asOf, timezone))
        throw reportingError("Future reporting dates are not supported");
      const basis = performanceBasis(
        sql,
        interval.start,
        interval.end,
        asOf,
        section === "list"
          ? [input.metric!]
          : section === "throughput"
            ? ["created", "delivered", "requested_returns"]
            : metrics,
      );
      const meta = {
        definitionVersion: PERFORMANCE_DEFINITION,
        unit: "orders",
        exact: true,
        asOf: asOf.toISOString(),
        generatedAt: asOf.toISOString(),
        timezone,
        timezoneSource: entity ? "company" : "explicit",
        interval: {
          from,
          to,
          start: interval.start.toISOString(),
          endExclusive: interval.end.toISOString(),
        },
        context: {
          tenantId: actor.tenantId,
          companyId: actor.companyId,
          membershipId: actor.membershipId,
        },
        partialCurrentPeriod: to === localDate(asOf, timezone),
        coverage: {
          delivery: "canonical_final_provenance",
          returns: "recorded_requests_only",
          physicalReturnsAvailable: false,
          backlogAvailable: false,
          deduplication: "distinct_order_earliest_event_in_period",
          duration: "creation_to_first_verified_final_delivery",
        },
      };
      if (section === "summary") {
        const [r] = await db.$queryRaw<
          Array<{
            created: bigint;
            delivered: bigint;
            requested_returns: bigint;
            samples: bigint;
            median: number | null;
            excluded: bigint;
            unverified: bigint;
            excluded_returns: bigint;
          }>
        >`${basis}
        SELECT count(*) FILTER(WHERE metric='created') created,count(*) FILTER(WHERE metric='delivered') delivered,
        count(*) FILTER(WHERE metric='requested_returns') requested_returns,count(*) FILTER(WHERE metric='delivery_duration') samples,
        percentile_cont(0.5) WITHIN GROUP(ORDER BY duration_seconds) FILTER(WHERE metric='delivery_duration') median,
        (SELECT count(*) FROM delivery d JOIN scoped o ON o.id=d."orderId" WHERE d.period_at IS NOT NULL AND
          (d.first_at<${interval.start} OR d.first_at>=${interval.end} OR d.first_at<o."createdAt")) excluded,
        (SELECT count(*) FROM scoped o WHERE o.status='delivered' AND NOT EXISTS(SELECT 1 FROM verified v WHERE v."orderId"=o.id)) unverified,
        (SELECT count(*) FROM "Tracking" t JOIN scoped o ON o.id=t."orderId" WHERE t.status='return_in_progress' AND NOT(${returnProvenance})
          AND t.timestamp>=${interval.start} AND t.timestamp<${interval.end} AND t.timestamp<=${asOf}) excluded_returns FROM events`;
        return {
          ...meta,
          counts: {
            created: exactReportCount(r.created),
            delivered: exactReportCount(r.delivered),
            requested_returns: exactReportCount(r.requested_returns),
          },
          duration: {
            unit: "seconds",
            medianSeconds: r.median === null ? null : Number(r.median),
            sampleSize: exactReportCount(r.samples),
            excludedOrders: exactReportCount(r.excluded),
          },
          unknown: {
            currentDeliveredWithoutVerifiedHistory: exactReportCount(
              r.unverified,
            ),
            excludedReturnRecords: exactReportCount(r.excluded_returns),
          },
        };
      }
      if (section === "throughput") {
        // Proven empty calendar buckets are generated server-side. Weekly bounds are clipped to requested days.
        const rows = await db.$queryRaw<
          Array<{
            bucket: string;
            created: bigint;
            delivered: bigint;
            requested_returns: bigint;
          }>
        >`${basis},
        days AS (SELECT generate_series(${from}::date,${to}::date,interval '1 day')::date AS bucket_date),
        buckets AS (SELECT DISTINCT ${input.grouping === "weekly" ? Prisma.sql`greatest(date_trunc('week',bucket_date)::date,${from}::date)` : Prisma.sql`bucket_date`} AS bucket_date FROM days)
        SELECT b.bucket_date::text bucket,count(e.id) FILTER(WHERE e.metric='created') created,count(e.id) FILTER(WHERE e.metric='delivered') delivered,
          count(e.id) FILTER(WHERE e.metric='requested_returns') requested_returns FROM buckets b LEFT JOIN events e ON
          ${input.grouping === "weekly" ? Prisma.sql`greatest(date_trunc('week',${performanceEventDate(timezone)})::date,${from}::date)` : Prisma.sql`${performanceEventDate(timezone)}::date`}=b.bucket_date
        GROUP BY b.bucket_date ORDER BY b.bucket_date`;
        return {
          ...meta,
          grouping: input.grouping,
          buckets: rows.map((r) => ({
            bucket: r.bucket,
            created: exactReportCount(r.created),
            delivered: exactReportCount(r.delivered),
            requested_returns: exactReportCount(r.requested_returns),
          })),
        };
      }
      const fingerprint = createHash("sha256")
        .update(
          JSON.stringify({
            definition: PERFORMANCE_DEFINITION,
            tenant: actor.tenantId,
            company: actor.companyId,
            membership: actor.membershipId,
            scope: where,
            permissions: [...actor.permissionCodes].sort(),
            from,
            to,
            timezone,
            metric: input.metric,
            search: input.search,
            grouping: input.grouping,
            limit: input.limit,
          }),
        )
        .digest("hex");
      const after = input.cursor
        ? decodePerformanceCursor(input.cursor, fingerprint)
        : null;
      const pattern = "%" + input.search.replace(/[\\%_]/g, "\\$&") + "%";
      const predicate = Prisma.sql`metric=${input.metric} AND (${!input.search} OR "orderNumber" ILIKE ${pattern} OR EXISTS(SELECT 1 FROM "Parcel" p WHERE p."orderId"=events.id AND p."parcelCode" ILIKE ${pattern}))`;
      const [r] = await db.$queryRaw<
        Array<{
          total: bigint;
          items: Array<{
            id: string;
            orderNumber: string;
            status: string;
            createdAt: string;
            at: string;
            durationSeconds: number | null;
          }>;
        }>
      >`${basis}
      SELECT count(*) total,(SELECT coalesce(jsonb_agg(page ORDER BY page.id),'[]'::jsonb) FROM (
        SELECT id,"orderNumber",status,to_char("createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",to_char(at,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,duration_seconds AS "durationSeconds" FROM events WHERE ${predicate}
        ${after ? Prisma.sql`AND id>${after}::uuid` : Prisma.empty} ORDER BY id LIMIT ${input.limit + 1}) page) items FROM events WHERE ${predicate}`;
      return {
        ...meta,
        metric: input.metric,
        search: input.search,
        total: exactReportCount(r.total),
        items: r.items.slice(0, input.limit),
        nextCursor:
          r.items.length > input.limit
            ? encodePerformanceCursor(fingerprint, r.items[input.limit - 1].id)
            : null,
      };
    })
  ).payload;
}
