import { Prisma, PrismaClient } from "@prisma/client";
import { z } from "zod";
import type { AppUser } from "../../../types/app-user";
import {managerOwnsTarget} from './manager-access';
import {
  companyMembershipPrimitives as memberGuards,
  operationalReadGuards as guards,
} from "./company-delegation";

const uuid = z.string().uuid();
const query = z
  .object({
    q: z.string().trim().max(160).default(""),
    profile: z.string().max(100).default("all"),
    scope: z.string().max(100).default("all"),
    access: z.enum(["all", "active", "revoked", "none"]).default("all"),
    membership: z
      .enum(["all", "active", "invited", "suspended"])
      .default("all"),
    page: z.coerce.number().int().min(1).max(10000).default(1),
    limit: z.coerce.number().int().min(1).max(20).default(20),
  })
  .strict();
const labels: Record<string, string> = {
  "operational-clerk.v1": "Clerk",
  "operational-dispatcher.v1": "Dispatcher",
  "operational-warehouse.v1": "Warehouse staff",
  "linehaul-member.v1": "Linehaul member (supplement required)",
  "linehaul-warehouse-member.v1": "Linehaul warehouse receiver",
  "warehouse-receipt-reporter.v1": "Receipt and damage reporter",
  "warehouse-case-owner.v1": "Case owner",
  "warehouse-damage-reviewer.v1": "Damage reviewer",
  "delivery-zone-viewer.v1": "Delivery zone viewer",
  "delivery-zone-editor.v1": "Delivery zone editor",
  "delivery-zone-publisher.v1": "Delivery zone publisher",
  "warehouse-connection-viewer.v1": "Warehouse connection viewer",
  "warehouse-connection-editor.v1": "Warehouse connection editor",
  "warehouse-connection-publisher.v1": "Warehouse connection publisher",
};
const capabilityLabels: Record<string, string> = {
  "notifications.read": "Read notifications",
  "organizations.read": "View organizations",
  "customers.read": "View customers",
  "customers.write": "Manage customer records",
  "shipment.view": "View shipments",
  "shipment.create": "Create shipments",
  "drivers.read": "View drivers",
  "shipment.assignCourier": "Assign couriers",
  "shipment.custody.intake": "Receive parcels into custody",
  "shipment.custody.receive": "Confirm parcel receipt",
  "shipment.custody.dispatch": "Dispatch parcels",
  "shipment.custody.last-mile-offer": "Offer last-mile work",
  "warehouse.incident.report": "Report warehouse incidents",
};
function fail(code: string, statusCode = 403): never {
  throw Object.assign(Error(code), { code, statusCode });
}
const label = (revision: string) =>
  labels[revision] ?? revision.replace(/\.v\d+$/, "").replace(/-/g, " ");
type Tx = Prisma.TransactionClient;
type Row = {
  id: string;
  userId: string;
  tenantMembershipId: string;
  name: string;
  email: string;
  membershipStatus: string;
  tenantMembershipStatus: string;
  authorizationVersion: number;
  profileRevision: string | null;
  enabled: boolean | null;
  warehouseIds: string[] | null;
  roleId: string | null;
};

async function accepted(tx: Tx, actor: AppUser) {
  const c = memberGuards.context(actor),
    authority = await guards.authority(tx, c),
    actorMember = await memberGuards.member(tx, c.companyMembershipId);
  const profiles = authority.acceptedProfiles??[
    ...Object.keys(guards.managedProfiles).filter(
      (k) => k.startsWith("operational-") || k.startsWith("linehaul-"),
    ),
    ...(await guards.incidentCeilingProfiles(tx, authority)),
    ...(await guards.deliveryZoneCeilingProfiles(tx, authority)),
    ...(await guards.connectionCeilingProfiles(tx, authority)),
  ].filter(p=>!authority.acceptedProfiles||authority.acceptedProfiles.includes(p));
  const directory = memberGuards
    .keys(actorMember)
    .includes("membership.invite");
  const company = await tx.organization.findUniqueOrThrow({
    where: { id: c.companyId },
    select: { id: true, name: true },
  });
  const warehouses = await tx.warehouse.findMany({
    where: { tenantId: c.tenantId, id: { in: authority.warehouseIds } },
    select: { id: true, name: true },
    orderBy: { id: "asc" },
    take: 21,
  });
  return { c, authority, profiles, directory, company, warehouses };
}
function inventory(a: Awaited<ReturnType<typeof accepted>>) {
  const { c, authority, profiles, directory } = a;
  // This is a bounded company-wide relation, not a filtered current UI page.
  // A delegate without directory authority sees only the existing manageable inventory.
  return Prisma.sql`SELECT m.id,m."userId",m."tenantMembershipId",m.status::text AS "membershipStatus",tm.status::text AS "tenantMembershipStatus",m."authorizationVersion",u.name,u.email,
  g."profileRevision",g.enabled,g."warehouseIds",g."roleId"
  FROM "CompanyMembership" m JOIN "User" u ON u.id=m."userId"
  JOIN "TenantMembership" tm ON tm.id=m."tenantMembershipId" AND tm."userId"=m."userId" AND tm."tenantId"=m."tenantId"
  LEFT JOIN "CompanyOperationalGrant" g ON g."membershipId"=m.id AND g."userId"=m."userId" AND g."tenantMembershipId"=m."tenantMembershipId"
   AND g."tenantId"=m."tenantId" AND g."companyId"=m."companyId" AND g."profileRevision"=ANY(${profiles}::text[]) AND g."warehouseIds" <@ ${authority.warehouseIds}::uuid[]
  WHERE m."tenantId"=${c.tenantId}::uuid AND m."companyId"=${c.companyId}::uuid
   AND (${directory} OR (g."membershipId" IS NOT NULL AND m."userId"<>${c.id}::uuid AND m.status='active' AND tm.status='active'
    AND NOT EXISTS(SELECT 1 FROM "CompanyDelegationAuthority" d WHERE d."membershipId"=m.id)
    AND NOT EXISTS(SELECT 1 FROM "MembershipRole" mr WHERE mr."membershipId"=m.id AND mr."roleId"<>g."roleId")))`;
}
function person(row: Row) {
  return {
    membershipId: row.id,
    userId: row.userId,
    name: row.name,
    email: row.email,
    membershipStatus: row.membershipStatus,
    tenantMembershipStatus: row.tenantMembershipStatus,
    authorizationVersion: row.authorizationVersion,
    profile: row.profileRevision ? label(row.profileRevision) : null,
    accessStatus:
      row.enabled === null ? "none" : row.enabled ? "active" : "revoked",
  };
}
export async function listPeopleAccess(
  db: PrismaClient,
  actor: AppUser,
  input: unknown,
) {
  const p = query.parse(input);
  return db.$transaction(
    async (tx) => {
      const a = await accepted(tx, actor);
      if (p.profile !== "all" && !a.profiles.includes(p.profile))
        fail("DELEGATION_FILTER_REJECTED", 400);
      if (
        !["all", "company"].includes(p.scope) &&
        !a.warehouses.some((w) => w.id === p.scope)
      )
        fail("DELEGATION_FILTER_REJECTED", 400);
      const search = "%" + p.q.replace(/[\\%_]/g, "\\$&") + "%";
      const filter = Prisma.sql`FROM (${inventory(a)}) i WHERE (i.name ILIKE ${search} OR i.email ILIKE ${search})
   AND (${p.profile}='all' OR i."profileRevision"=${p.profile})
   AND (${p.scope}='all' OR (${p.scope}='company' AND cardinality(i."warehouseIds")=0) OR ${p.scope}=ANY(i."warehouseIds"::text[]))
   AND (${p.access}='all' OR (${p.access}='none' AND i."profileRevision" IS NULL) OR (${p.access}='active' AND i.enabled=true) OR (${p.access}='revoked' AND i.enabled=false))
   AND (${p.membership}='all' OR i."membershipStatus"=${p.membership})`;
      const total = (
        await tx.$queryRaw<{ total: number }[]>(
          Prisma.sql`SELECT count(*)::int AS total ${filter}`,
        )
      )[0].total;
      const rows = await tx.$queryRaw<Row[]>(
        Prisma.sql`SELECT * ${filter} ORDER BY lower(i.name),i.id LIMIT ${p.limit} OFFSET ${(p.page - 1) * p.limit}`,
      );
      return {
        contract: "people-access.v1",
        company: a.company,
        directory: a.directory,
        canInvite: a.directory,
        profiles: a.profiles.map((revision) => ({
          revision,
          label: label(revision),
          scopeKind:
            revision === "operational-clerk.v1" ||
            revision === "operational-dispatcher.v1" ||
            revision === "linehaul-member.v1"
              ? "company"
              : "warehouse",
          directChange:
            revision.startsWith("operational-") ||
            revision.startsWith("linehaul-"),
        })),
        scopes: a.warehouses,
        items: rows.map(person),
        total,
        page: p.page,
        limit: p.limit,
      };
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      maxWait: 3000,
      timeout: 15000,
    },
  );
}
export async function readPersonAccess(
  db: PrismaClient,
  actor: AppUser,
  membershipId: string,
) {
  uuid.parse(membershipId);
  return db.$transaction(
    async (tx) => {
      const a = await accepted(tx, actor),
        row = (
          await tx.$queryRaw<Row[]>(
            Prisma.sql`SELECT * FROM (${inventory(a)}) i WHERE i.id=${membershipId}::uuid`,
          )
        )[0];
      if (!row) fail("DELEGATION_PERSON_UNAVAILABLE", 404);
      const grants = [];
      if (row.profileRevision) {
        let manageable = true;
        try {
          if (row.userId === a.c.id) throw Error("self");
          const m = await memberGuards.member(tx, row.id);
          if (
            m.roles.some((r) => r.roleId !== row.roleId) ||
            (await tx.companyDelegationAuthority.findUnique({
              where: { membershipId: row.id },
              select: { membershipId: true },
            }))
          )
            throw Error("separate");
          guards.assertManagedScopes(m, {
            enabled: !!row.enabled,
            warehouseIds: row.warehouseIds ?? [],
          });
          await guards.withinCeiling(
            tx,
            a.authority,
            row.profileRevision as Parameters<typeof guards.withinCeiling>[2],
            row.warehouseIds ?? [],
          );
          if(!await managerOwnsTarget(tx,a.c.companyMembershipId,row.id))throw Error('separate');
        } catch (error) {
          if (
            (error as { statusCode?: number }).statusCode &&
            (error as { statusCode?: number }).statusCode !== 403
          )
            throw error;
          manageable = false;
        }
        const manager =
          (
            await tx.$queryRaw<
              { name: string; id: string }[]
            >`SELECT u.name,u.id FROM "CompanyDelegationAction" j JOIN "User" u ON u.id=j."actorUserId" WHERE j."tenantId"=${a.c.tenantId}::uuid AND j."companyId"=${a.c.companyId}::uuid AND j."targetMembershipId"=${row.id}::uuid AND j.action IN ('grant','revoke') ORDER BY j."createdAt" DESC,j."operationId" DESC LIMIT 1`
          )[0] ??
          (
            await tx.$queryRaw<
              { name: string; id: string }[]
            >`SELECT u.name,u.id FROM "CompanyInvitation" i JOIN "CompanyMembership" m ON m.id=i."inviterMembershipId" AND m."tenantId"=i."tenantId" AND m."companyId"=i."companyId" JOIN "User" u ON u.id=m."userId" WHERE i."tenantId"=${a.c.tenantId}::uuid AND i."companyId"=${a.c.companyId}::uuid AND i."acceptedMembershipId"=${row.id}::uuid ORDER BY i."createdAt" DESC LIMIT 1`
          )[0];
        const scope = (row.warehouseIds ?? []).map((id) => ({
          id,
          name:
            a.warehouses.find((w) => w.id === id)?.name ??
            "Unavailable warehouse",
        }));
        const permissions =
          guards.managedProfiles[
            row.profileRevision as keyof typeof guards.managedProfiles
          ] ?? [];
        grants.push({
          id: "operational:" + row.id,
          workflow: "operational",
          profileRevision: row.profileRevision,
          label: label(row.profileRevision),
          scope: scope.length
            ? scope
            : [{ id: a.c.companyId, name: a.company.name }],
          scopeKind: scope.length ? "warehouse" : "company",
          status: row.enabled ? "active" : "revoked",
          managedBy:
            manager?.id === a.c.id
              ? "You"
              : (manager?.name ?? "Operational invitation workflow"),
          capabilities: permissions.map((key) => ({
            key,
            label:
              capabilityLabels[key] ??
              key.replace(/\./g, " · ").replace(/-/g, " "),
          })),
          canChange:
            manageable &&
            !!row.enabled &&
            (row.profileRevision.startsWith("operational-") ||
              row.profileRevision.startsWith("linehaul-")),
          canRevoke: manageable && !!row.enabled,
          explanation:
            row.userId === a.c.id
              ? "You cannot change your own access."
              : !manageable
                ? "View-only: this membership or its additional access is controlled by another workflow or is outside your current delegation."
                : !row.enabled
                  ? "This access is revoked. Membership and unrelated access are unchanged."
                  : !row.profileRevision.startsWith("operational-") &&
                      !row.profileRevision.startsWith("linehaul-")
                    ? "Changing this profile requires its invitation acceptance workflow. Exact revocation remains available."
                    : "Changes apply only to this operational grant and invalidate sessions for this company membership.",
        });
      }
      return {
        contract: "person-access.v1",
        company: a.company,
        person: person(row),
        grants,
        coverage:
          "Operational grants visible within your accepted delegation. Financial, driver, cash, linehaul supplements and Live Map grants are managed separately; directory membership does not establish their authority.",
      };
    },
    { maxWait: 3000, timeout: 15000 },
  );
}
export async function readPeopleActivity(
  db: PrismaClient,
  actor: AppUser,
  input: unknown,
) {
  const p = z
    .object({
      membershipId: uuid.optional(),
      operationId: uuid.optional(),
      page: z.coerce.number().int().min(1).max(10000).default(1),
      limit: z.coerce.number().int().min(1).max(20).default(20),
    })
    .strict()
    .parse(input);
  return db.$transaction(
    async (tx) => {
      const a = await accepted(tx, actor);
      if (
        p.membershipId &&
        !(
          await tx.$queryRaw<Row[]>(
            Prisma.sql`SELECT * FROM (${inventory(a)}) i WHERE i.id=${p.membershipId}::uuid`,
          )
        ).length
      )
        fail("DELEGATION_PERSON_UNAVAILABLE", 404);
      const where = Prisma.sql`j."tenantId"=${a.c.tenantId}::uuid AND j."companyId"=${a.c.companyId}::uuid AND j."actorMembershipId"=${a.c.companyMembershipId}::uuid AND j.action IN ('invite','cancel','grant','revoke')
   ${p.membershipId ? Prisma.sql`AND j."targetMembershipId"=${p.membershipId}::uuid` : Prisma.empty}
   ${p.operationId ? Prisma.sql`AND j."operationId"=${p.operationId}::uuid` : Prisma.empty}`;
      const total = (
        await tx.$queryRaw<{ total: number }[]>(
          Prisma.sql`SELECT count(*)::int AS total FROM "CompanyDelegationAction" j WHERE ${where}`,
        )
      )[0].total;
      const items = await tx.$queryRaw<
        {
          operationId: string;
          action: string;
          reason: string;
          createdAt: Date;
          personName: string | null;
          personEmail: string | null;
          actorName: string;
          profileRevision: string | null;
          invitationId: string | null;
        }[]
      >(Prisma.sql`SELECT j."operationId",j.action,j.reason,j."createdAt",u.name AS "personName",coalesce(u.email,i.email) AS "personEmail",actor.name AS "actorName",coalesce(j.result->>'profileRevision',i."profileRevision") AS "profileRevision",i.id AS "invitationId"
   FROM "CompanyDelegationAction" j JOIN "User" actor ON actor.id=j."actorUserId"
   LEFT JOIN "CompanyMembership" m ON m.id=j."targetMembershipId" AND m."tenantId"=j."tenantId" AND m."companyId"=j."companyId" LEFT JOIN "User" u ON u.id=m."userId"
   LEFT JOIN "CompanyInvitation" i ON i.id::text=j.result->>'invitationId' AND i."tenantId"=j."tenantId" AND i."companyId"=j."companyId" AND i."inviterMembershipId"=j."actorMembershipId"
   WHERE ${where} ORDER BY j."createdAt" DESC,j."operationId" DESC LIMIT ${p.limit} OFFSET ${(p.page - 1) * p.limit}`);
      return {
        contract: "people-activity.v1",
        coverage:
          "Your recorded operational invitation and access actions in this company. Separate workflow histories are not included.",
        items: items.map((item) => ({
          ...item,
          profile: item.profileRevision ? label(item.profileRevision) : null,
        })),
        total,
        page: p.page,
        limit: p.limit,
      };
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      maxWait: 3000,
      timeout: 15000,
    },
  );
}
