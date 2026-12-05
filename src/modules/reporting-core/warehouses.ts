import { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { AppUser } from "../../types/app-user";
import { freshAnalyticsRead } from "../analytics-core/application/analyticsScope";
import { reportingIdentity } from "./authority";
import {
  performanceInput,
  performanceInterval,
  exactReportCount,
  encodePerformanceCursor,
  decodePerformanceCursor,
  performanceEventDate,
} from "./performance";
import { localDate, validateTimezone, reportingError } from "./time";

export const WAREHOUSE_DEFINITION = "warehouses.v1";
export const warehouseMetrics = [
  "held",
  "waiting",
  "unknown",
  "receipts",
  "handovers",
  "stays",
] as const;
export const warehouseInput = performanceInput.omit({ metric: true }).extend({
  metric: z.enum(warehouseMetrics).optional(),
  warehouseId: z.string().uuid().optional(),
  band: z.enum(["under24", "24to48", "48to72", "72plus", "unknown"]).optional(),
});

/** All accepted transitions stay in the timeline until the final warehouse scope filter.
 * Aggregate completion is a duplicate representation, never a second entry.
 * Offers, physical checks, manifests and packing are not custody transitions.
 */
export function warehouseBasis(scope: Prisma.Sql, asOf: Date) {
  return Prisma.sql`WITH scoped AS (
    SELECT o.id,o."orderNumber" FROM "Order" o WHERE ${scope}
  ), parcels AS (
    SELECT p.id,p."orderId",p."parcelCode",o."orderNumber" FROM "Parcel" p JOIN scoped o ON o.id=p."orderId"
  ), raw AS (
    SELECT c.id,p.id AS "parcelId",c."createdAt" AT TIME ZONE 'UTC' AS at,
      CASE WHEN c.action IN ('intake','receive') THEN 'warehouse' WHEN c.action='deliver' THEN 'delivered' ELSE 'driver' END AS target,
      CASE WHEN c.action IN ('intake','receive') THEN c."warehouseId" ELSE NULL END AS warehouse,
      c.sequence::bigint AS tie, 'canonical' AS provenance, CASE WHEN c.action IN ('transport-accept','last-mile-accept') THEN c."warehouseId" ELSE NULL END AS origin
    FROM "OrderCustodyAction" c JOIN scoped o ON o.id=c."orderId"
      JOIN "OrderCustodyParcel" cp ON cp."actionId"=c.id AND cp."orderId"=c."orderId"
      JOIN parcels p ON p.id=cp."parcelId" AND p."orderId"=c."orderId"
    WHERE c.action IN ('intake','receive','transport-accept','last-mile-accept','deliver')
      AND c.phase=CASE c.action WHEN 'intake' THEN 'warehouse' WHEN 'receive' THEN 'warehouse'
        WHEN 'transport-accept' THEN 'transport' WHEN 'last-mile-accept' THEN 'last-mile' ELSE 'delivered' END
      AND c."beforeState"->>'aggregateOnly' IS DISTINCT FROM 'true'
      AND c.intent->>'contract' IS DISTINCT FROM 'parcel-receiving-v2'
      AND c."createdAt"<=${asOf}
    UNION ALL
    SELECT c.id,p.id,c."createdAt" AT TIME ZONE 'UTC','unknown',NULL::uuid,c.sequence::bigint,'unproven',c."warehouseId"
    FROM "OrderCustodyAction" c JOIN parcels p ON p."orderId"=c."orderId"
    WHERE c.action IN ('transport-accept','last-mile-accept','deliver') AND c."createdAt"<=${asOf}
      AND NOT EXISTS(SELECT 1 FROM "OrderCustodyParcel" cp WHERE cp."actionId"=c.id AND cp."orderId"=c."orderId")
    UNION ALL
    SELECT e.id,p.id,e."createdAt",CASE WHEN e.kind='receipt' THEN 'warehouse' ELSE 'driver' END,
      CASE WHEN e.kind='receipt' THEN w.id ELSE NULL END,0::bigint,'exact', CASE WHEN e.kind='accept-load' THEN (SELECT f."warehouseId" FROM "WarehouseReceiptOffer" f WHERE f.id::text=COALESCE(e."beforeState"->>'pendingOfferId',e."afterState"->>'offerId') AND f."sessionId"=s.id) ELSE NULL END
    FROM "WarehouseParcelEvent" e JOIN "WarehouseReceiptSession" s ON s.id=e."sessionId"
      JOIN "Order" o ON o.id=s."orderId" AND o."tenantId"=s."tenantId" AND o."ownerOrgId"=s."companyId"
      JOIN parcels p ON p.id=e."parcelId" AND p."orderId"=s."orderId"
      JOIN "WarehouseOperation" op ON op."operationId"=e."operationId" AND op."tenantId"=s."tenantId" AND op."companyId"=s."companyId" AND op."orderId"=s."orderId" AND op.kind=CASE e.kind WHEN 'receipt' THEN 'receive' ELSE e.kind END
      LEFT JOIN "Warehouse" w ON w.id::text=e."afterState"->>'warehouseId' AND w."tenantId"=s."tenantId"
    WHERE e.kind IN ('receipt','accept-load') AND e."createdAt"<=${asOf}
      AND (e.kind='receipt' AND w.id IS NOT NULL OR e.kind='accept-load' AND EXISTS (
        SELECT 1 FROM "WarehouseReceiptOffer" f
        JOIN "WarehouseReceiptOfferParcel" fp ON fp."offerId"=f.id AND fp."sessionId"=s.id AND fp."parcelId"=p.id
        JOIN "LinehaulManifestParcel" m ON m.id=fp."manifestParcelId" AND m."parcelId"=p.id AND m."orderId"=s."orderId" AND m."loadedOperationId"=e."operationId"
        WHERE f.id::text=COALESCE(e."beforeState"->>'pendingOfferId',e."afterState"->>'offerId') AND f."sessionId"=s.id AND f.kind='driver' AND m."tripId"=f."linehaulTripId" AND m."loadStopId"=f."linehaulStopId" AND m."tenantId"=s."tenantId" AND m."companyId"=s."companyId"
          AND f."tenantId"=s."tenantId" AND f."companyId"=s."companyId"
      ))
  ), ordered AS (
    SELECT r.*,lag(target) OVER sequence AS previous_target,lag(warehouse) OVER sequence AS previous_warehouse,
      EXISTS(SELECT 1 FROM raw other WHERE other."parcelId"=r."parcelId" AND other.at=r.at AND (other.target,other.warehouse) IS DISTINCT FROM (r.target,r.warehouse)) AS ambiguous
    FROM raw r WINDOW sequence AS (PARTITION BY "parcelId" ORDER BY at,tie,id)
  ), transitions AS (
    SELECT *,CASE WHEN ambiguous OR target='warehouse' AND warehouse IS NULL THEN 'unknown' ELSE target END AS holder
    FROM ordered WHERE previous_target IS NULL OR (target,warehouse) IS DISTINCT FROM (previous_target,previous_warehouse) OR ambiguous
  ), paired AS (
    SELECT *,lag(holder) OVER sequence AS entry_holder,lag(warehouse) OVER sequence AS entry_warehouse,
      lag(at) OVER sequence AS entry_at,lag(id) OVER sequence AS entry_id
    FROM transitions WINDOW sequence AS (PARTITION BY "parcelId" ORDER BY at,tie,id)
  ), latest AS (SELECT DISTINCT ON ("parcelId") * FROM transitions ORDER BY "parcelId",at DESC,tie DESC,id DESC),
  state AS (
    SELECT DISTINCT ON (p.id) p.id AS "parcelId",s.id AS session,s."createdAt",s."sourceEventId",st."warehouseId",st."holderMembershipId"
    FROM parcels p JOIN "WarehouseParcelState" st ON st."parcelId"=p.id AND st."orderId"=p."orderId"
      JOIN "WarehouseReceiptSession" s ON s.id=st."sessionId" AND s."orderId"=p."orderId"
    ORDER BY p.id,s."createdAt" DESC,s.id DESC
  ), current_inventory AS (
    SELECT p.*,COALESCE(l.warehouse,st."warehouseId") AS warehouse,
      CASE WHEN l.holder='warehouse' AND (st.session IS NULL OR st."warehouseId"=l.warehouse) THEN l.at ELSE NULL END AS entry_at,
      l.id AS entry_id
    FROM parcels p LEFT JOIN latest l ON l."parcelId"=p.id LEFT JOIN state st ON st."parcelId"=p.id
    WHERE (l.holder='warehouse' AND (st.session IS NULL OR st."warehouseId"=l.warehouse))
      OR l.id IS NULL AND st."warehouseId" IS NOT NULL AND st."holderMembershipId" IS NULL
  ), inventory AS (
    SELECT *,CASE WHEN entry_at IS NULL THEN 'unknown' WHEN ${asOf}::timestamptz-entry_at<interval '24 hours' THEN 'under24'
      WHEN ${asOf}::timestamptz-entry_at<interval '48 hours' THEN '24to48'
      WHEN ${asOf}::timestamptz-entry_at<interval '72 hours' THEN '48to72' ELSE '72plus' END AS band
    FROM current_inventory
  ), events AS (
    SELECT id,"parcelId",warehouse,at,'receipts' AS metric,NULL::timestamptz AS entry_at,NULL::double precision AS duration_seconds,provenance FROM paired WHERE holder='warehouse'
    UNION ALL
    SELECT id,"parcelId",COALESCE(origin,entry_warehouse),at,'handovers',entry_at,extract(epoch FROM at-entry_at)::double precision,provenance FROM paired
      WHERE holder='driver' AND COALESCE(origin,entry_warehouse) IS NOT NULL AND (entry_at IS NULL OR at>=entry_at) AND (origin IS NULL OR entry_warehouse IS NULL OR origin=entry_warehouse)
    UNION ALL
    SELECT id,"parcelId",entry_warehouse,at,'stays',entry_at,extract(epoch FROM at-entry_at)::double precision,provenance FROM paired
      WHERE holder='driver' AND entry_holder='warehouse' AND at>=entry_at
  )`;
}

export async function readWarehouses(
  requested: AppUser,
  raw: unknown,
  section: "position" | "flow" | "stays" | "list",
) {
  const input = warehouseInput.parse(raw);
  if (section === "list" && !input.metric)
    throw reportingError("Choose a warehouse metric");
  if (
    section !== "list" &&
    (input.metric || input.cursor || input.search || input.band)
  )
    throw reportingError("Unsupported report filters");
  return (
    await freshAnalyticsRead(async (db) => {
      await db.$executeRaw`SET LOCAL TIME ZONE 'UTC'`;
      const { actor } = await reportingIdentity(db, requested);
      // Exact warehouse scope is the operational parcel read boundary. Current order
      // warehouse is deliberately not used, since split custody and historic exits differ.
      const where = {
        tenantId: actor.tenantId!,
        ownerOrgId: actor.companyId!,
        OR: [{ assignedOrgId: null }, { assignedOrgId: actor.companyId! }],
      };
      const sql = Prisma.sql`o."tenantId"=${actor.tenantId}::uuid AND o."ownerOrgId"=${actor.companyId}::uuid AND (o."assignedOrgId" IS NULL OR o."assignedOrgId"=${actor.companyId}::uuid)`;
      const warehouseIds = [
        ...new Set(
          (actor.scopes ?? [])
            .filter((s) => s.scopeType === "warehouse")
            .map((s) => s.scopeRefId)
            .filter((id): id is string => !!id),
        ),
      ].sort();
      if (!warehouseIds.length || warehouseIds.length > 100)
        throw reportingError(
          "Explicit warehouse reporting scope required",
          403,
        );
      const warehouses = await db.warehouse.findMany({
        where: { tenantId: actor.tenantId!, id: { in: warehouseIds } },
        select: { id: true, name: true },
        orderBy: { id: "asc" },
      });
      if (
        input.warehouseId &&
        !warehouses.some((w) => w.id === input.warehouseId)
      )
        throw reportingError("Warehouse scope unavailable", 403);
      const selected = input.warehouseId
        ? [input.warehouseId]
        : warehouses.map((w) => w.id);
      if (!selected.length)
        throw reportingError("Warehouse scope unavailable", 403);
      const permitted = Prisma.sql`warehouse IN (${Prisma.join(selected.map((id) => Prisma.sql`${id}::uuid`))})`;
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
      const historical =
        section === "flow" ||
        section === "stays" ||
        (section === "list" &&
          ["receipts", "handovers", "stays"].includes(input.metric!));
      if (!!input.from !== !!input.to)
        throw reportingError("Choose both range dates");
      const to = input.to ?? localDate(asOf, timezone),
        from =
          input.from ??
          new Date(Date.parse(to) - 6 * 86400000).toISOString().slice(0, 10);
      const interval = performanceInterval(from, to, timezone);
      if (to > localDate(asOf, timezone))
        throw reportingError("Future reporting dates are not supported");
      if (!historical && (input.from || input.to))
        throw reportingError("Current inventory is not date filtered");
      if (historical && input.band) throw reportingError("Age bands apply to current inventory");
      const basis = warehouseBasis(sql, asOf);
      const meta = {
        definitionVersion: WAREHOUSE_DEFINITION,
        unit: "parcels",
        durationUnit: "seconds",
        exact: true,
        asOf: asOf.toISOString(),
        generatedAt: asOf.toISOString(),
        timezone,
        context: {
          tenantId: actor.tenantId,
          companyId: actor.companyId,
          membershipId: actor.membershipId,
        },
        interval: historical
          ? {
              from,
              to,
              start: interval.start.toISOString(),
              endExclusive: interval.end.toISOString(),
            }
          : null,
        currentPosition: !historical,
        partialCurrentPeriod: historical && to === localDate(asOf, timezone),
      };
      const [coverage] = await db.$queryRaw<
        Array<{
          unpaired: bigint;
          ambiguous: bigint;
          unproven: bigint;
          missing: bigint;
          missing_events: bigint;
          duplicate: bigint;
        }>
      >`${basis} SELECT
      (SELECT count(*) FROM paired WHERE origin IN (${Prisma.join(selected.map((id) => Prisma.sql`${id}::uuid`))}) AND holder IN ('driver','delivered') AND entry_holder IS DISTINCT FROM 'warehouse') + (SELECT count(*) FROM paired WHERE holder='delivered' AND entry_holder='warehouse' AND entry_warehouse IN (${Prisma.join(selected.map(id=>Prisma.sql`${id}::uuid`))})) AS unpaired,
      (SELECT count(DISTINCT "parcelId") FROM transitions WHERE ambiguous AND ${permitted}) AS ambiguous,
      (SELECT count(*) FROM state st JOIN parcels p ON p.id=st."parcelId" LEFT JOIN latest l ON l."parcelId"=p.id WHERE l.holder='warehouse' AND l.warehouse IN (${Prisma.join(selected.map((id) => Prisma.sql`${id}::uuid`))}) AND st."warehouseId" IS DISTINCT FROM l.warehouse) AS unproven,
      (SELECT count(*) FROM "OrderCustodyAction" c JOIN scoped o ON o.id=c."orderId" WHERE c.action IN ('intake','receive','transport-accept','last-mile-accept','deliver') AND c."warehouseId" IN (${Prisma.join(selected.map((id) => Prisma.sql`${id}::uuid`))}) AND c."createdAt"<=${asOf} AND c."beforeState"->>'aggregateOnly' IS DISTINCT FROM 'true' AND NOT EXISTS(SELECT 1 FROM "OrderCustodyParcel" cp WHERE cp."actionId"=c.id AND cp."orderId"=c."orderId")) AS missing,
      (SELECT count(*) FROM ordered WHERE target='warehouse' AND previous_target='warehouse' AND warehouse=previous_warehouse AND ${permitted}) AS duplicate,
      (SELECT count(*) FROM "WarehouseParcelEvent" e JOIN "WarehouseReceiptSession" s ON s.id=e."sessionId" JOIN scoped o ON o.id=s."orderId" JOIN "WarehouseParcelState" st ON st."sessionId"=s.id AND st."parcelId"=e."parcelId" WHERE e.kind IN ('receipt','accept-load') AND e."createdAt"<=${asOf}
        AND st."warehouseId" IN (${Prisma.join(selected.map((id) => Prisma.sql`${id}::uuid`))})
        AND NOT EXISTS(SELECT 1 FROM raw r WHERE r.id=e.id AND r."parcelId"=e."parcelId")) AS missing_events`;
      const common = {
        ...meta,
        coverage: {
          unpairedExits: exactReportCount(coverage.unpaired),
          ambiguousParcels: exactReportCount(coverage.ambiguous),
          conflictingCurrentStates: exactReportCount(coverage.unproven),
          unprovenAcceptedRecords: exactReportCount(coverage.missing),
          unprovenParcelEvents: exactReportCount(coverage.missing_events),
          duplicateRepresentations: exactReportCount(coverage.duplicate),
          basis: "exact_accepted_parcel_custody",
          inspection: "sealed_manifest_is_not_individual_inspection",
        },
      };
      if (section === "position") {
        const rows = await db.$queryRaw<
          Array<{
            warehouse: string;
            held: bigint;
            under24: bigint;
            "24to48": bigint;
            "48to72": bigint;
            "72plus": bigint;
            unknown: bigint;
            oldest: number | null;
          }>
        >`${basis} SELECT warehouse,count(*) AS held,
        count(*) FILTER(WHERE band='under24') AS under24,count(*) FILTER(WHERE band='24to48') AS "24to48",count(*) FILTER(WHERE band='48to72') AS "48to72",
        count(*) FILTER(WHERE band='72plus') AS "72plus",count(*) FILTER(WHERE band='unknown') AS unknown,
        max(extract(epoch FROM ${asOf}::timestamptz-entry_at))::double precision AS oldest FROM inventory WHERE ${permitted} GROUP BY warehouse`;
        const breakdown = warehouses
          .filter((w) => selected.includes(w.id))
          .map((w) => {
            const r = rows.find((r) => r.warehouse === w.id);
            return {
              warehouseId: w.id,
              name: w.name,
              held: exactReportCount(r?.held ?? 0),
              bands: Object.fromEntries(
                ["under24", "24to48", "48to72", "72plus", "unknown"].map(
                  (k) => [k, exactReportCount(r?.[k as keyof typeof r] ?? 0)],
                ),
              ),
              oldestSeconds: r?.oldest ?? null,
            };
          });
        return {
          ...common,
          counts: {
            held: breakdown.reduce((n, w) => n + w.held, 0),
            waiting: breakdown.reduce((n, w) => n + w.bands["72plus"], 0),
            unknown: breakdown.reduce((n, w) => n + w.bands.unknown, 0),
          },
          warehouses: breakdown,
        };
      }
      const period = Prisma.sql`${permitted} AND at>=${interval.start} AND at<${interval.end} AND at<=${asOf}`;
      if (section === "flow") {
        const rows = await db.$queryRaw<
          Array<{ bucket: string; receipts: bigint; handovers: bigint }>
        >`${basis}, days AS (SELECT generate_series(${from}::date,${to}::date,interval '1 day')::date AS day), buckets AS (
        SELECT DISTINCT ${input.grouping === "weekly" ? Prisma.sql`greatest(date_trunc('week',day)::date,${from}::date)` : Prisma.sql`day`} AS day FROM days), selected AS (SELECT *,at AT TIME ZONE 'UTC' AS utc_at FROM events WHERE ${period} AND metric IN ('receipts','handovers'))
        SELECT b.day::text AS bucket,count(e.id) FILTER(WHERE metric='receipts') AS receipts,count(e.id) FILTER(WHERE metric='handovers') AS handovers FROM buckets b LEFT JOIN selected e ON
        ${input.grouping === "weekly" ? Prisma.sql`greatest(date_trunc('week',${performanceEventDate(timezone, Prisma.sql`e.utc_at`)})::date,${from}::date)` : Prisma.sql`${performanceEventDate(timezone, Prisma.sql`e.utc_at`)}::date`}=b.day GROUP BY b.day ORDER BY b.day`;
        return {
          ...common,
          grouping: input.grouping,
          buckets: rows.map((r) => ({
            bucket: r.bucket,
            receipts: exactReportCount(r.receipts),
            handovers: exactReportCount(r.handovers),
          })),
        };
      }
      if (section === "stays") {
        const [r] = await db.$queryRaw<
          Array<{ median: number | null; p90: number | null; samples: bigint }>
        >`${basis} SELECT percentile_cont(0.5) WITHIN GROUP(ORDER BY duration_seconds) AS median,percentile_cont(0.9) WITHIN GROUP(ORDER BY duration_seconds) AS p90,count(*) AS samples FROM events WHERE ${period} AND metric='stays'`;
        return {
          ...common,
          medianSeconds: r.median,
          p90Seconds: r.p90,
          sampleSize: exactReportCount(r.samples),
        };
      }
      const fingerprint = createHash("sha256")
        .update(
          JSON.stringify({
            definition: WAREHOUSE_DEFINITION,
            context: meta.context,
            scope: where,
            selected,
            from: historical ? from : null,
            to: historical ? to : null,
            timezone,
            metric: input.metric,
            band: input.band,
            search: input.search,
            limit: input.limit,
          }),
        )
        .digest("hex");
      const after = input.cursor
        ? decodePerformanceCursor(input.cursor, fingerprint)
        : null;
      const pattern = "%" + input.search.replace(/[\\%_]/g, "\\$&") + "%";
      const rowsBasis = historical
        ? Prisma.sql`SELECT md5(e.id::text||p.id::text)::uuid AS id,p.id AS "parcelId",p."orderId",p."parcelCode",p."orderNumber",e.warehouse,e.at,e.entry_at,e.duration_seconds,e.provenance FROM events e JOIN parcels p ON p.id=e."parcelId" WHERE ${period} AND metric=${input.metric}`
        : Prisma.sql`SELECT id,id AS "parcelId","orderId","parcelCode","orderNumber",warehouse,entry_at AS at,entry_at,NULL::double precision AS duration_seconds,'current' AS provenance FROM inventory WHERE ${permitted} AND ${input.metric === "waiting" ? Prisma.sql`band='72plus'` : input.metric === "unknown" ? Prisma.sql`band='unknown'` : Prisma.sql`true`} ${input.band ? Prisma.sql`AND band=${input.band}` : Prisma.empty}`;
      const [r] = await db.$queryRaw<
        Array<{
          total: bigint;
          items: Array<{
            id: string;
            parcelId: string;
            orderId: string;
            parcelCode: string;
            orderNumber: string;
            warehouse: string;
            at: string | null;
            entryAt: string | null;
            durationSeconds: number | null;
            provenance: string;
          }>;
        }>
      >`${basis}, list_rows AS (${rowsBasis}), matching AS (SELECT * FROM list_rows WHERE ${!input.search} OR "parcelCode" ILIKE ${pattern} OR "orderNumber" ILIKE ${pattern})
      SELECT count(*) AS total,(SELECT coalesce(jsonb_agg(page ORDER BY id,"parcelId"),'[]'::jsonb) FROM (
        SELECT id,"parcelId","orderId","parcelCode","orderNumber",warehouse,at,"entry_at" AS "entryAt",duration_seconds AS "durationSeconds",provenance FROM matching ${after ? Prisma.sql`WHERE id>${after}::uuid` : Prisma.empty} ORDER BY id,"parcelId" LIMIT ${input.limit + 1}) page) AS items FROM matching`;
      // The internal row key binds event and exact parcel, including partial multi-parcel receipts.
      return {
        ...common,
        metric: input.metric,
        search: input.search,
        total: exactReportCount(r.total),
        items: r.items.slice(0, input.limit).map((item) => ({
          ...item,
          warehouseName:
            warehouses.find((w) => w.id === item.warehouse)?.name ??
            "Authorized warehouse",
        })),
        nextCursor:
          r.items.length > input.limit
            ? encodePerformanceCursor(fingerprint, r.items[input.limit - 1].id)
            : null,
      };
    })
  ).payload;
}
