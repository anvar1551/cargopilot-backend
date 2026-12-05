import { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { AppUser } from '../../types/app-user';
import { freshAnalyticsRead } from '../analytics-core/application/analyticsScope';
import { reportingAuthority } from './authority';
import { verifiedDeliveriesFrom } from './delivery';
import { reportingDay, reportingError, validateTimezone } from './time';
import { getSlaPolicy } from '../analytics-core/application/analyticsV2';
import { DRIVER_PROFILES } from '../identity-access/application/driver-profiles';
import prisma from '../../config/prismaClient';
import { requireTripActor, type TripActor } from '../linehaul-core/access';

export const DEFINITION = 'reporting-foundation.v1';
export const cohorts = ['awaiting_assignment','active_shipments','needs_attention','delivered_today'] as const;
export const reportingInput = z.object({ timezone: z.string().max(80).optional(), cohort: z.enum(cohorts).optional(),
  search: z.string().trim().max(100).default(''), after: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(100).default(25) }).strict();
type Input = z.infer<typeof reportingInput>;
type Row = { id: string; orderNumber: string; status: string; stages: string[]; reasons: string[] };

/** A single set-based projection feeds both summary and list predicates. No mutation services. */
export function overviewProjection(scope: Prisma.Sql, actor: AppUser, asOf: Date, start: Date, end: Date, policy={staleHours:48,overdueGraceHours:0}, tripAccess:TripActor|null=null) {
  const warehouses = actor.scopes.filter(s => s.scopeType === 'warehouse').map(s => s.scopeRefId);
  // Match the existing incident queue: explicit warehouse scope AND incident/read capability.
  const canSeeIncidents = actor.permissionCodes.some(p => ['shipment.view','warehouse.incident.report','warehouse.incident.followUp','warehouse.incident.review'].includes(p));
  return Prisma.sql`WITH scoped AS (
    SELECT o.* FROM "Order" o WHERE ${scope}
  ), parcel_inventory AS (
    SELECT p."orderId",count(*)::int n FROM "Parcel" p JOIN scoped o ON o.id=p."orderId" GROUP BY p."orderId"
  ), eligible_drivers AS (
    SELECT m.id,m."userId",e."driverType" FROM "CompanyMembership" m
    JOIN "TenantMembership" tm ON tm.id=m."tenantMembershipId" AND tm."userId"=m."userId" AND tm."tenantId"=m."tenantId" AND tm.status='active'
    JOIN "CompanyDriverEligibility" e ON e."membershipId"=m.id AND e."userId"=m."userId" AND e."tenantMembershipId"=tm.id AND e."tenantId"=m."tenantId" AND e."companyId"=m."companyId"
    JOIN "CompanyDriverAction" a ON a."operationId"=e."acceptedOperationId" AND a."targetMembershipId"=m.id AND a."tenantId"=m."tenantId" AND a."companyId"=m."companyId"
    JOIN "Role" r ON r.id=e."roleId" AND r."companyId"=m."companyId"
    WHERE m."tenantId"=${actor.tenantId}::uuid AND m."companyId" IN (SELECT DISTINCT "ownerOrgId" FROM scoped) AND m.status='active' AND e.enabled
      AND EXISTS(SELECT 1 FROM "Organization" company WHERE company.id=m."companyId" AND company."tenantId"=m."tenantId" AND company.type='company' AND company."isActive")
      AND a.action IN ('accept','grant') AND a.result->>'companyMembershipId'=m.id::text AND a.result->>'profileRevision'=e."profileRevision"
      AND r.code=e."profileRevision" AND NOT r."isSystem" AND NOT r."isOwnerRole"
      AND ((e."profileRevision"='local-driver.v1' AND e."driverType"='local') OR (e."profileRevision"='linehaul-driver.v1' AND e."driverType"='linehaul'))
      AND (m."branchId" IS NULL OR EXISTS(SELECT 1 FROM "Organization" b WHERE b.id=m."branchId" AND b."tenantId"=m."tenantId" AND b."isActive"))
      AND NOT EXISTS(SELECT 1 FROM "MembershipScope" s WHERE s."membershipId"=m.id)
      AND (SELECT count(*) FROM "MembershipRole" mr WHERE mr."membershipId"=m.id)=1
      AND EXISTS(SELECT 1 FROM "MembershipRole" mr WHERE mr."membershipId"=m.id AND mr."roleId"=r.id)
      AND (SELECT array_agg(p.key ORDER BY p.key) FROM "RolePermission" rp JOIN "Permission" p ON p.id=rp."permissionId" WHERE rp."roleId"=r.id)
        =CASE WHEN e."driverType"='local' THEN ${[...DRIVER_PROFILES['local-driver.v1']].sort()}::text[] ELSE ${[...DRIVER_PROFILES['linehaul-driver.v1']].sort()}::text[] END
  ), custody AS (
    SELECT DISTINCT ON (c."orderId") c.* FROM "OrderCustodyAction" c JOIN scoped o ON o.id=c."orderId"
    WHERE c."tenantId"=o."tenantId" AND c."companyId"=o."ownerOrgId" ORDER BY c."orderId",c.sequence DESC
  ), sessions AS (
    SELECT DISTINCT ON (s."orderId") s.* FROM "WarehouseReceiptSession" s JOIN scoped o ON o.id=s."orderId"
    WHERE s."tenantId"=o."tenantId" AND s."companyId"=o."ownerOrgId" ORDER BY s."orderId",s."createdAt" DESC,s.id DESC
  ), allocation AS (
    SELECT DISTINCT m."parcelId",m."orderId" FROM "LinehaulManifestParcel" m
    JOIN scoped o ON o.id=m."orderId" AND o."tenantId"=m."tenantId" AND o."ownerOrgId"=m."companyId"
    JOIN "LinehaulTrip" t ON t.id=m."tripId" AND t."tenantId"=m."tenantId" AND t."companyId"=m."companyId"
    JOIN "OrderLeg" l ON l.id=m."orderLegId" AND l."orderId"=m."orderId"
    WHERE m."removedAt" IS NULL AND m."allocationClosedAt" IS NULL AND m."publishedAt" IS NOT NULL
      AND t.status NOT IN ('draft','cancelled','completed') AND l.status::text NOT IN ('completed','cancelled')
      AND EXISTS(SELECT 1 FROM eligible_drivers d WHERE d.id=t."driverMembershipId" AND d."driverType"='linehaul')
  ), parcels AS (
    SELECT s."orderId",count(*)::int n,
      count(*) FILTER(WHERE p."warehouseId" IS NOT NULL)::int warehouse,
      count(*) FILTER(WHERE p."holderMembershipId" IS NOT NULL)::int driver,
      count(*) FILTER(WHERE (p."warehouseId" IS NULL AND p."holderMembershipId" IS NULL)
        OR (p."warehouseId" IS NOT NULL AND p."holderMembershipId" IS NOT NULL)
        OR (p."holderMembershipId" IS NOT NULL AND NOT EXISTS(SELECT 1 FROM eligible_drivers d WHERE d.id=p."holderMembershipId")))::int unknown,
      count(*) FILTER(WHERE p."pendingOfferId" IS NOT NULL)::int pending,
      count(*) FILTER(WHERE p."pendingOfferId" IS NOT NULL AND offer.kind='driver')::int pending_assignment,
      count(*) FILTER(WHERE p."warehouseId" IS NOT NULL AND a."parcelId" IS NULL AND p."pendingOfferId" IS NULL)::int unallocated
    FROM sessions s JOIN "WarehouseParcelState" p ON p."sessionId"=s.id AND p."orderId"=s."orderId"
    LEFT JOIN "WarehouseReceiptOffer" offer ON offer.id=p."pendingOfferId" AND offer."sessionId"=s.id AND offer."tenantId"=s."tenantId" AND offer."companyId"=s."companyId"
    LEFT JOIN allocation a ON a."parcelId"=p."parcelId" AND a."orderId"=p."orderId" GROUP BY s."orderId"
  ), activity AS (
    SELECT e."orderId",max(e.at) at FROM (
      SELECT c."orderId",c."createdAt" at FROM "OrderCustodyAction" c JOIN scoped o ON o.id=c."orderId" AND o."tenantId"=c."tenantId" AND o."ownerOrgId"=c."companyId"
        WHERE c.action IN ('intake','transport-accept','receive','last-mile-accept','deliver')
      UNION ALL SELECT s."orderId",e."createdAt" FROM "WarehouseParcelEvent" e JOIN sessions s ON s.id=e."sessionId"
        WHERE e.kind IN ('receipt','transport-accept','dispatch','receive','last-mile-accept')
      UNION ALL SELECT t."orderId",t.timestamp FROM "Tracking" t JOIN scoped o ON o.id=t."orderId"
        WHERE t.status::text IN ('pickup_in_progress','picked_up') AND t."orderLegId" IS NULL AND t."actorId" IS NOT NULL
      UNION ALL SELECT m."orderId",greatest(p."arrivedAt",p."departedAt") FROM "LinehaulStopProgress" p
        JOIN "LinehaulManifestParcel" m ON m."tripId"=p."tripId" AND m."tenantId"=p."tenantId" AND m."companyId"=p."companyId"
        JOIN scoped o ON o.id=m."orderId" AND o."tenantId"=m."tenantId" AND o."ownerOrgId"=m."companyId"
        JOIN "LinehaulTripStop" stop ON stop.id=p."stopId"
        JOIN "LinehaulTripStop" load ON load.id=m."loadStopId"
        JOIN "LinehaulTripStop" unload ON unload.id=m."unloadStopId"
        WHERE m."publishedAt" IS NOT NULL AND m."removedAt" IS NULL AND stop.sequence BETWEEN load.sequence AND unload.sequence
    ) e GROUP BY e."orderId"
  ), deliveries AS (
    SELECT c."orderId",bool_or(c."createdAt">=${start} AND c."createdAt"<${end}) today
    ${verifiedDeliveriesFrom()}
    GROUP BY c."orderId"
  ), incidents AS (
    SELECT i."orderId",array_agg(DISTINCT ('blocking_'||i.kind)) reasons FROM "WarehouseIncident" i
    JOIN scoped o ON o.id=i."orderId" AND o."tenantId"=i."tenantId" AND o."ownerOrgId"=i."companyId"
    WHERE ${canSeeIncidents} AND i."companyId"=${actor.companyId}::uuid AND i."warehouseId"=ANY(${warehouses}::uuid[]) AND i."dispatchHold"
    GROUP BY i."orderId"
  ), trip_issues AS (
    SELECT DISTINCT m."orderId" FROM "LinehaulManifestParcel" m
    JOIN scoped o ON o.id=m."orderId" AND o."tenantId"=m."tenantId" AND o."ownerOrgId"=m."companyId"
    JOIN "LinehaulTrip" trip ON trip.id=m."tripId" AND trip."tenantId"=m."tenantId" AND trip."companyId"=m."companyId"
    WHERE ${!!tripAccess} AND m."companyId"=${actor.companyId}::uuid AND m."removedAt" IS NULL AND m."allocationClosedAt" IS NULL AND m."unloadedOperationId" IS NULL
      AND m."publishedAt" IS NOT NULL AND trip.status IN ('published','in_progress')
      AND ${tripAccess?.profile==='linehaul-driver.v1'?Prisma.sql`trip."driverMembershipId"=${actor.companyMembershipId}::uuid`:Prisma.sql`true`}
      AND NOT EXISTS(SELECT 1 FROM "LinehaulTripStop" s WHERE s."tripId"=trip.id AND NOT(s."warehouseId"=ANY(${tripAccess?.warehouseIds??[]}::uuid[])))
      AND EXISTS(SELECT 1 FROM "LinehaulTripEvent" e WHERE e."tripId"=trip.id AND e."tenantId"=m."tenantId" AND e."companyId"=m."companyId" AND e.kind='execution-issue')
  ), basis AS (
    SELECT o.id,o."orderNumber",o.status::text status,o."createdAt",o."expectedDeliveryAt",c.phase,
      coalesce(p.n,0) n,CASE WHEN c.phase IN ('last-mile','delivered') THEN 0 ELSE coalesce(p.warehouse,0) END warehouse,
      CASE WHEN c.phase='last-mile' THEN greatest(coalesce(p.n,0),1) ELSE coalesce(p.driver,0) END driver,coalesce(p.unknown,0) unknown,
      coalesce(p.pending,0) pending,coalesce(p.pending_assignment,0) pending_assignment,coalesce(p.unallocated,0) unallocated,
      o.status::text NOT IN ('delivered','cancelled','returned') nonterminal,
      coalesce(d.today,false) delivered_today,
      (o.status='delivered' AND d."orderId" IS NULL) unverified_delivery,
      coalesce(act.at,o."createdAt") activity_at,
      coalesce(i.reasons,ARRAY[]::text[]) incident_reasons,
      ti."orderId" IS NOT NULL trip_issue,
      (c.phase IS NULL AND p."orderId" IS NULL AND
        (o."currentWarehouseId" IS NOT NULL OR o.status::text NOT IN ('pending','assigned','pickup_in_progress','picked_up') OR
        (o.status::text IN ('assigned','pickup_in_progress','picked_up') AND NOT EXISTS(SELECT 1 FROM eligible_drivers d WHERE d."userId"=o."assignedDriverId" AND d."driverType"='local'))))
        OR coalesce(p.unknown,0)>0
        OR (s.id IS NOT NULL AND coalesce(p.n,0)<>coalesce(inventory.n,0))
        OR (o.status::text NOT IN ('pending','cancelled','returned','delivered') AND coalesce(inventory.n,0)=0)
        OR (coalesce(p.unallocated,0)>0 AND coalesce(o."serviceType"::text,'') NOT IN ('DOOR_TO_DOOR','POINT_TO_DOOR')
          AND coalesce(c.phase,'') NOT IN ('transport-offered','last-mile-offered','last-mile','delivered'))
        OR (coalesce(c.phase,'') IN ('pickup-offered','pickup-held','transport-offered','transport','last-mile-offered','last-mile')
          AND NOT EXISTS(SELECT 1 FROM eligible_drivers d WHERE d.id=c."driverMembershipId"
            AND d."driverType"=CASE WHEN c.phase IN ('transport','transport-offered') THEN 'linehaul' ELSE 'local' END)) AS inconsistent,
      EXISTS(SELECT 1 FROM "OrderDeliveryCoverageDecision" dc WHERE dc."orderId"=o.id AND dc."tenantId"=o."tenantId" AND dc."companyId"=o."ownerOrgId"
        AND (dc.basis IS DISTINCT FROM jsonb_build_object('longitude',o."dropoffLng",'latitude',o."dropoffLat",'serviceType',coalesce(o."serviceType"::text,''))
        OR dc.result->>'status' IN ('outside_coverage','conflict','missing_location','not_configured'))) AS routing_discrepancy
    FROM scoped o LEFT JOIN custody c ON c."orderId"=o.id LEFT JOIN parcels p ON p."orderId"=o.id
      LEFT JOIN sessions s ON s."orderId"=o.id LEFT JOIN parcel_inventory inventory ON inventory."orderId"=o.id
      LEFT JOIN activity act ON act."orderId"=o.id LEFT JOIN deliveries d ON d."orderId"=o.id LEFT JOIN incidents i ON i."orderId"=o.id
      LEFT JOIN trip_issues ti ON ti."orderId"=o.id
  ), projection AS (
    SELECT *, nonterminal AND NOT inconsistent AND
      (status='pending' OR phase IN ('transport-offered','last-mile-offered') OR pending_assignment>0 OR (unallocated>0 AND coalesce(phase,'') NOT IN ('last-mile','delivered'))) awaiting_assignment,
      nonterminal AND (n>0 OR phase IS NOT NULL OR status IN ('pickup_in_progress','picked_up')) active_shipments,
      array_remove(ARRAY[
        CASE WHEN nonterminal AND status IN ('exception','return_in_progress') THEN 'exception_or_return' END,
        CASE WHEN nonterminal AND "expectedDeliveryAt"<${new Date(asOf.getTime()-policy.overdueGraceHours*3600000)} THEN 'delivery_overdue' END,
        CASE WHEN nonterminal AND activity_at<${new Date(asOf.getTime()-policy.staleHours*3600000)} THEN 'no_operational_activity' END,
        CASE WHEN nonterminal AND inconsistent THEN 'stage_requires_review' END
        ,CASE WHEN nonterminal AND warehouse>0 AND routing_discrepancy THEN 'recorded_coverage_requires_review' END
        ,CASE WHEN nonterminal AND trip_issue THEN 'blocking_trip_execution_issue' END
      ],NULL)||incident_reasons reasons,
      array_remove(ARRAY[
        CASE WHEN warehouse>0 THEN 'warehouse_waiting' END,CASE WHEN driver>0 THEN 'driver_custody' END,
        CASE WHEN warehouse>0 AND driver>0 THEN 'split_custody' END,
        CASE WHEN pending_assignment>0 OR phase IN ('transport-offered','last-mile-offered') THEN 'driver_acceptance_pending' END,
        CASE WHEN pending>pending_assignment OR phase='pickup-offered' THEN 'warehouse_receipt_pending' END,
        CASE WHEN phase IS NOT NULL THEN phase END,
        CASE WHEN n=0 AND phase IS NULL THEN status END
      ],NULL) stages
    FROM basis
  )`;
}

export async function readOverview(requested: AppUser, raw: unknown) {
  const input: Input = reportingInput.parse(raw);
  if(input.timezone)validateTimezone(input.timezone);
  return (await freshAnalyticsRead(async db => {
    const { actor, sql: scope } = await reportingAuthority(db, requested);
    let tripAccess:TripActor|null=null;
    // Negative-only optimization: candidate grants still pass the complete existing validator.
    const candidates = await db.$queryRaw<Array<{id:string}>>`SELECT g.id FROM "LinehaulAccessGrant" g
      JOIN "CompanyMembership" m ON m.id=g."membershipId" AND m."tenantId"=g."tenantId" AND m."companyId"=g."companyId"
        AND m."authorizationVersion"=g."authorityVersion" AND m.status='active'
      JOIN "LinehaulAccessAction" a ON a.id=g."acceptedActionId" AND a.action='accept' AND a."actorMembershipId"=g."membershipId"
        AND a."targetMembershipId"=g."membershipId" AND a."tenantId"=g."tenantId" AND a."companyId"=g."companyId"
      WHERE g."tenantId"=${actor.tenantId}::uuid AND g."companyId"=${actor.companyId}::uuid
        AND g."membershipId"=${actor.companyMembershipId}::uuid AND g."revokedAt" IS NULL LIMIT 1`;
    if(candidates.length)try{tripAccess=await requireTripActor(prisma,actor,'linehaul.trip.view');}
    catch(e){if((e as {statusCode?:number}).statusCode!==403)throw e;}
    await db.$executeRaw`SET LOCAL TIME ZONE 'UTC'`;
    const entity = await db.financeLegalEntity.findFirst({ where: { tenantId: actor.tenantId, companyId: actor.companyId, isActive: true }, select: { timezone: true } });
    if(!entity&&!input.timezone)throw Object.assign(reportingError('Select an IANA reporting timezone'),{timezoneRequired:true});
    const timezone = validateTimezone(entity?.timezone ?? input.timezone);
    const asOf = new Date(), day = reportingDay(asOf,timezone);
    const policy=await getSlaPolicy(db);
    const projection = overviewProjection(scope,actor,asOf,day.start,day.end,policy,tripAccess);
    const metadata = { definitionVersion: DEFINITION, unit: 'orders', exact: true, timezone, timezoneSource: entity ? 'company' : 'explicit',
      asOf: asOf.toISOString(), generatedAt: asOf.toISOString(), day: day.day, dayStart: day.start.toISOString(), nextDayStart: day.end.toISOString(),
      policy: { staleOperationalHours:policy.staleHours, overdueGraceHours:policy.overdueGraceHours }, context: { tenantId:actor.tenantId,companyId:actor.companyId,membershipId:actor.membershipId } };
    const predicate = !input.cohort ? Prisma.sql`true` : input.cohort==='needs_attention' ? Prisma.sql`cardinality(reasons)>0` : Prisma.sql`${Prisma.raw(input.cohort)}=true`;
    const search = input.search ? Prisma.sql`AND ("orderNumber" ILIKE ${'%'+input.search.replace(/[\\%_]/g,'\\$&')+'%'} OR EXISTS(
      SELECT 1 FROM "Parcel" p WHERE p."orderId"=projection.id AND p."parcelCode" ILIKE ${'%'+input.search.replace(/[\\%_]/g,'\\$&')+'%'}))` : Prisma.empty;
    const [r] = await db.$queryRaw<Array<Record<string,any>>>`${projection} SELECT
        count(*) FILTER(WHERE awaiting_assignment)::bigint awaiting_assignment,
        count(*) FILTER(WHERE active_shipments)::bigint active_shipments,
        count(*) FILTER(WHERE cardinality(reasons)>0)::bigint needs_attention,
        count(*) FILTER(WHERE delivered_today)::bigint delivered_today,
        count(*) FILTER(WHERE status='returned')::bigint returned,
        count(*) FILTER(WHERE unverified_delivery)::bigint unverified,
        count(*) FILTER(WHERE (${predicate}) ${search})::bigint total,
        ${input.cohort ? Prisma.sql`(SELECT coalesce(jsonb_agg(page ORDER BY page.id),'[]'::jsonb) FROM (
          SELECT id,"orderNumber",status,stages,reasons FROM projection WHERE ${predicate} ${search}
          ${input.after?Prisma.sql`AND id>${input.after}::uuid`:Prisma.empty} ORDER BY id LIMIT ${input.limit+1}
        ) page)` : Prisma.sql`'[]'::jsonb`} AS items FROM projection`;
    const exactCount=(value:bigint)=>{const n=Number(value);if(!Number.isSafeInteger(n)||n<0)throw reportingError('Reporting count exceeds supported exact representation',503);return n;};
    const summary = { ...metadata, counts: Object.fromEntries(cohorts.map(k=>[k,exactCount(r[k])])),
        returns: { currentStateOrders:exactCount(r.returned), periodThroughputAvailable:false },
        completeness: { unverifiedLegacyDeliveredOrders:exactCount(r.unverified), deliveryHistory:'canonical_events_only' } };
    if(!input.cohort)return summary;
    const rows = r.items as Row[];
    return { ...summary, cohort:input.cohort, search:input.search, total:exactCount(r.total), items:rows.slice(0,input.limit),
      nextCursor:rows.length>input.limit?rows[input.limit-1].id:null };
  })).payload;
}


