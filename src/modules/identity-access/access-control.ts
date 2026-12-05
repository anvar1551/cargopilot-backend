import { MembershipStatus, Prisma } from "@prisma/client";
import prisma from "../../config/prismaClient";
import { AccessSnapshot, ScopeItem } from "./types";
import type { AppUser } from "../../types/app-user";
import { requireAcceptedDriver } from "./application/driver-eligibility";
import { DRIVER_PROFILES } from "./application/driver-profiles";

type AuthUser = AppUser;

type CacheEntry = {
  expiresAt: number;
  value: AccessSnapshot;
};

const accessCache = new Map<string, CacheEntry>();
const defaultAccessCacheTtlMs = 120_000;
const accessCacheTtlMs = (() => {
  const configured = Number(process.env.ACCESS_SCOPE_CACHE_TTL_MS ?? defaultAccessCacheTtlMs);
  if (!Number.isFinite(configured)) return defaultAccessCacheTtlMs;
  return Math.min(defaultAccessCacheTtlMs, Math.max(15_000, Math.trunc(configured)));
})();

const accessCacheGc = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of accessCache.entries()) {
    if (now >= entry.expiresAt) {
      accessCache.delete(key);
    }
  }
}, 60_000);
accessCacheGc.unref();

function cacheKey(userId: string, membershipId: string) {
  return `${userId}:${membershipId}`;
}

type ExpectedTenantContext = {
  tenantId?: string;
  tenantMembershipId?: string;
  companyId?: string;
  companyMembershipId?: string;
  requireFresh?: boolean;
};

function matchesExpectedContext(value: AccessSnapshot, expected: ExpectedTenantContext) {
  const supplied = [expected.tenantId, expected.tenantMembershipId, expected.companyId, expected.companyMembershipId];
  if (supplied.some(Boolean) && supplied.some((item) => !item)) return false;
  if (!supplied.some(Boolean)) return true;
  return value.tenantId === expected.tenantId
    && value.tenantMembershipId === expected.tenantMembershipId
    && value.companyId === expected.companyId
    && value.companyMembershipId === expected.companyMembershipId;
}

function readAccessCache(userId: string, membershipId: string, expected: ExpectedTenantContext) {
  const key = cacheKey(userId, membershipId);
  const hit = accessCache.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    accessCache.delete(key);
    return null;
  }
  return matchesExpectedContext(hit.value, expected) ? hit.value : null;
}

function writeAccessCache(value: AccessSnapshot) {
  accessCache.set(cacheKey(value.userId, value.membershipId), {
    value,
    expiresAt: Date.now() + accessCacheTtlMs,
  });
}

export function clearIdentityAccessCacheForUser(userId: string) {
  const normalized = String(userId || "").trim();
  if (!normalized) return;
  for (const key of accessCache.keys()) {
    if (key.startsWith(`${normalized}:`)) {
      accessCache.delete(key);
    }
  }
}

function orWhere<T>(items: T[]): T | null {
  if (items.length === 0) return null;
  if (items.length === 1) return items[0];
  return { OR: items } as T;
}

function uniqueScopeRefs(scopes: ScopeItem[], scopeType: ScopeItem["scopeType"]) {
  return Array.from(
    new Set(
      scopes
        .filter((item) => item.scopeType === scopeType)
        .map((item) => item.scopeRefId)
        .filter(Boolean),
    ),
  );
}

export async function loadAccessSnapshot(args: {
  userId: string;
  membershipId: string;
  tenantId?: string;
  tenantMembershipId?: string;
  companyId?: string;
  companyMembershipId?: string;
  requireFresh?: boolean;
  explicitScopesOnly?: boolean;
}, transaction?: Prisma.TransactionClient): Promise<AccessSnapshot | null> {
  const source = transaction ?? prisma;
  const userId = String(args.userId || "").trim();
  const membershipId = String(args.membershipId || "").trim();
  if (!userId || !membershipId) return null;

  if (!transaction && !args.requireFresh && !args.explicitScopesOnly) {
    const cached = readAccessCache(userId, membershipId, args);
    if (cached) return cached;
  }

  const membership = await source.companyMembership.findFirst({
    where: {
      id: membershipId,
      userId,
      status: MembershipStatus.active,
    },
    select: {
      id: true,
      status: true,
      companyId: true,
      branchId: true,
      driverEligibility: { select: { membershipId: true } },
      tenantId: true,
      tenantMembershipId: true,
      tenant: { select: { id: true, status: true } },
      tenantMembership: { select: { id: true, tenantId: true, userId: true, status: true } },
      company: { select: { id: true, tenantId: true, isActive: true } },
      branch: { select: { id: true, tenantId: true, isActive: true } },
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          warehouseId: true,
          customerEntityId: true,
        },
      },
      scopes: {
        select: {
          scopeType: true,
          scopeRefId: true,
        },
      },
      roles: {
        select: {
          role: {
            select: {
              code: true,
              rolePermissions: {
                select: {
                  permission: {
                    select: { key: true },
                  },
                },
              },
            },
          },
        },
      },
    },
  });

  if (!membership
    || membership.status !== MembershipStatus.active
    || !membership.tenantId
    || !membership.tenantMembershipId
    || membership.tenant?.id !== membership.tenantId
    || membership.tenant.status !== "active"
    || membership.tenantMembership?.id !== membership.tenantMembershipId
    || membership.tenantMembership.status !== MembershipStatus.active
    || membership.tenantMembership.userId !== userId
    || membership.tenantMembership.tenantId !== membership.tenantId
    || membership.company.id !== membership.companyId
    || membership.company.tenantId !== membership.tenantId
    || !membership.company.isActive
    || (membership.branch && (membership.branch.tenantId !== membership.tenantId || !membership.branch.isActive))) {
    return null;
  }

  const permissionCodes = Array.from(
    new Set(
      membership.roles.flatMap((item) =>
        item.role.rolePermissions.map((rp) => rp.permission.key),
      ),
    ),
  );
  const roleCodes = Array.from(new Set(membership.roles.map((item) => item.role.code)));

  if (membership.driverEligibility) {
    try {
      const accepted = await requireAcceptedDriver(source, { tenantId: membership.tenantId, companyId: membership.companyId }, membership.id);
      // A replacement between the two reads must not return the previous profile's
      // permissions together with the new accepted classification.
      if (membership.roles.length !== 1 || roleCodes[0] !== accepted.profileRevision || membership.scopes.length ||
          JSON.stringify([...permissionCodes].sort()) !== JSON.stringify([...DRIVER_PROFILES[accepted.profileRevision]].sort())) return null;
    }
    catch { return null; }
  }

  const scopes: ScopeItem[] =
    membership.scopes.length > 0 || args.explicitScopesOnly || !!membership.driverEligibility
      ? membership.scopes.map((item) => ({
          scopeType: item.scopeType,
          scopeRefId: item.scopeRefId,
        }))
      : [
          {
            scopeType: "company",
            scopeRefId: membership.companyId,
          },
        ];

  const snapshot: AccessSnapshot = {
    userId: membership.user.id,
    membershipId: membership.id,
    companyMembershipId: membership.id,
    companyId: membership.companyId,
    tenantId: membership.tenantId,
    tenantMembershipId: membership.tenantMembershipId,
    branchId: membership.branchId ?? null,
    warehouseId: membership.driverEligibility ? null : membership.user.warehouseId ?? null,
    customerEntityId: membership.driverEligibility ? null : membership.user.customerEntityId ?? null,
    email: membership.user.email ?? "",
    name: membership.user.name ?? "",
    roleCodes,
    permissionCodes,
    scopes,
  };
  if (!matchesExpectedContext(snapshot, args)) return null;
  if (!transaction && !args.explicitScopesOnly) writeAccessCache(snapshot);
  return snapshot;
}

export async function hasPermission(user: AuthUser, permission: string) {
  if (Array.isArray(user.permissionCodes) && user.permissionCodes.includes(permission)) {
    return true;
  }
  const snapshot = await loadAccessSnapshot({
    userId: user.id,
    membershipId: user.membershipId,
    companyMembershipId: user.companyMembershipId,
    companyId: user.companyId,
    tenantId: user.tenantId,
    tenantMembershipId: user.tenantMembershipId,
  });
  if (!snapshot) return false;
  return snapshot.permissionCodes.includes(permission);
}

export function hasAnyPermissionSync(user: AuthUser, permissions: string[]) {
  const set = new Set(Array.isArray(user.permissionCodes) ? user.permissionCodes : []);
  return permissions.some((permission) => set.has(permission));
}

export function scopedIdsFor(
  user: AuthUser,
  scopeType:
    | "company"
    | "branch"
    | "warehouse"
    | "agent"
    | "pickup_point"
    | "carrier"
    | "client",
) {
  if (!Array.isArray(user.scopes)) return [];
  return Array.from(
    new Set(
      user.scopes
        .filter((scope) => scope.scopeType === scopeType)
        .map((scope) => scope.scopeRefId)
        .filter(Boolean),
    ),
  );
}

function collectOrganizationScopeIds(scopes: ScopeItem[]) {
  return Array.from(
    new Set(
      scopes
        .filter((item) =>
          item.scopeType === "company" ||
          item.scopeType === "branch" ||
          item.scopeType === "agent" ||
          item.scopeType === "pickup_point" ||
          item.scopeType === "carrier" ||
          item.scopeType === "client",
        )
        .map((item) => item.scopeRefId)
        .filter(Boolean),
    ),
  );
}

async function expandOrganizationScopeIds(seedIds: string[]) {
  const normalized = Array.from(
    new Set(seedIds.map((value) => String(value || "").trim()).filter(Boolean)),
  );
  if (normalized.length === 0) return [] as string[];

  const seen = new Set(normalized);
  let frontier = normalized;
  let depth = 0;

  // Guard against accidental cycles and pathological trees.
  while (frontier.length > 0 && depth < 16) {
    const rows = await prisma.organization.findMany({
      where: { parentOrgId: { in: frontier } },
      select: { id: true },
    });
    const next: string[] = [];
    for (const row of rows) {
      if (!seen.has(row.id)) {
        seen.add(row.id);
        next.push(row.id);
      }
    }
    frontier = next;
    depth += 1;
  }

  return Array.from(seen);
}

export async function authorize(user: AuthUser, permission: string) {
  const ok = await hasPermission(user, permission);
  if (ok) return;
  const err = new Error("Forbidden") as Error & { statusCode: number };
  err.statusCode = 403;
  throw err;
}

function buildOrgScopedOrderWhere(scopes: ScopeItem[]): Prisma.OrderWhereInput | null {
  const orgIds = Array.from(
    new Set(
      scopes
        .filter((item) =>
          item.scopeType === "company" ||
          item.scopeType === "branch" ||
          item.scopeType === "agent" ||
          item.scopeType === "pickup_point" ||
          item.scopeType === "carrier" ||
          item.scopeType === "client",
        )
        .map((item) => item.scopeRefId),
    ),
  );
  if (orgIds.length === 0) return null;
  return {
    OR: [{ ownerOrgId: { in: orgIds } }, { assignedOrgId: { in: orgIds } }],
  };
}

function hasRoleCode(snapshot: AccessSnapshot, predicate: (code: string) => boolean) {
  return snapshot.roleCodes.some((code) => predicate(String(code || "").toLowerCase()));
}

function isCustomerWorkspaceOnly(snapshot: AccessSnapshot) {
  const hasCustomerRole = hasRoleCode(
    snapshot,
    (code) => code === "customer" || code === "client" || code.includes("customer"),
  );
  if (!hasCustomerRole) return false;

  const hasOperationalRole = hasRoleCode(
    snapshot,
    (code) =>
      code === "admin" ||
      code === "super_admin" ||
      code === "superadmin" ||
      code === "owner" ||
      code === "manager" ||
      code.includes("manager") ||
      code.includes("warehouse") ||
      code.includes("driver") ||
      code.includes("courier") ||
      code.includes("dispatcher") ||
      code.includes("support") ||
      code.includes("accountant"),
  );

  return !hasOperationalRole;
}

async function buildOrderScopeWhereInternal(
  user: AuthUser,
  requiredPermission: string | undefined,
  includeGlobalUserBindings: boolean,
): Promise<Prisma.OrderWhereInput | null> {
  const snapshot = await loadAccessSnapshot({
    userId: user.id,
    membershipId: user.membershipId,
    companyMembershipId: user.companyMembershipId,
    companyId: user.companyId,
    tenantId: user.tenantId,
    tenantMembershipId: user.tenantMembershipId,
    requireFresh: true,
    explicitScopesOnly: !includeGlobalUserBindings,
  });
  if (!snapshot) return { id: "__no_access__" };
  return orderScopeFromSnapshot(snapshot, user.id, requiredPermission, includeGlobalUserBindings);
}

/** Pure compiler for a server-loaded snapshot. Callers remain responsible for fresh admission. */
export function orderScopeFromSnapshot(
  snapshot: AccessSnapshot, userId: string, requiredPermission: string | undefined,
  includeGlobalUserBindings = false,
): Prisma.OrderWhereInput {
  if (requiredPermission && !snapshot.permissionCodes.includes(requiredPermission)) {
    return { id: "__no_access__" };
  }

  if (isCustomerWorkspaceOnly(snapshot)) {
    if (!includeGlobalUserBindings) return { id: "__no_access__" };
    return {
      AND: [
        { tenantId: snapshot.tenantId },
        snapshot.customerEntityId
          ? { customerEntityId: snapshot.customerEntityId }
          : { id: "__no_access__" },
      ],
    };
  }

  const clauses: Prisma.OrderWhereInput[] = [];
  const orgScope = buildOrgScopedOrderWhere(snapshot.scopes);
  if (orgScope) clauses.push(orgScope);

  const warehouseIds = uniqueScopeRefs(snapshot.scopes, "warehouse");
  if (warehouseIds.length > 0) {
    clauses.push({ currentWarehouseId: { in: warehouseIds } });
  }

  if (
    includeGlobalUserBindings && snapshot.permissionCodes.includes("shipment.view") &&
    snapshot.warehouseId
  ) {
    clauses.push({ currentWarehouseId: snapshot.warehouseId });
  }

  if (snapshot.permissionCodes.includes("shipment.assignCourier")) {
    clauses.push({ assignedDriverId: userId });
  }

  if (
    includeGlobalUserBindings && (snapshot.permissionCodes.includes("shipment.view") ||
      snapshot.permissionCodes.includes("shipment.update")) &&
    snapshot.customerEntityId
  ) {
    clauses.push({ customerEntityId: snapshot.customerEntityId });
  }

  return {
    AND: [
      { tenantId: snapshot.tenantId },
      orWhere<Prisma.OrderWhereInput>(clauses) ?? { id: "__no_access__" },
    ],
  };
}

/** Existing compatibility policy; other callers retain their current behavior. */
export function buildOrderScopeWhere(user: AuthUser, requiredPermission?: string) {
  return buildOrderScopeWhereInternal(user, requiredPermission, true);
}

/** Explicit membership/object scopes only; never infer access from user-global business links. */
export function buildMembershipOrderScopeWhere(user: AuthUser, requiredPermission: string) {
  return buildOrderScopeWhereInternal(user, requiredPermission, false);
}

export async function buildSupportScopeWhere(
  user: AuthUser,
): Promise<Prisma.SupportTicketWhereInput | null> {
  const snapshot = await loadAccessSnapshot({
    userId: user.id,
    membershipId: user.membershipId,
    companyMembershipId: user.companyMembershipId,
    companyId: user.companyId,
    tenantId: user.tenantId,
    tenantMembershipId: user.tenantMembershipId,
  });
  if (!snapshot) return { id: "__no_access__" };

  if (isCustomerWorkspaceOnly(snapshot)) {
    return snapshot.customerEntityId
      ? { customerEntityId: snapshot.customerEntityId }
      : { id: "__no_access__" };
  }

  const clauses: Prisma.SupportTicketWhereInput[] = [];
  const orgIds = Array.from(
    new Set(
      snapshot.scopes
        .filter((item) =>
          item.scopeType === "company" ||
          item.scopeType === "branch" ||
          item.scopeType === "agent" ||
          item.scopeType === "pickup_point" ||
          item.scopeType === "carrier" ||
          item.scopeType === "client",
        )
        .map((item) => item.scopeRefId),
    ),
  );
  if (orgIds.length > 0) {
    clauses.push({
      OR: [{ ownerOrgId: { in: orgIds } }, { assignedOrgId: { in: orgIds } }],
    });
  }
  if (snapshot.permissionCodes.includes("support.assign")) {
    clauses.push({ ownerId: user.id });
  }
  if (snapshot.customerEntityId) {
    clauses.push({ customerEntityId: snapshot.customerEntityId });
  }
  return orWhere<Prisma.SupportTicketWhereInput>(clauses) ?? { id: "__no_access__" };
}

export async function buildCustomerEntityScopeWhere(
  user: AuthUser,
): Promise<Prisma.CustomerEntityWhereInput | null> {
  const snapshot = await loadAccessSnapshot({
    userId: user.id,
    membershipId: user.membershipId,
    companyMembershipId: user.companyMembershipId,
    companyId: user.companyId,
    tenantId: user.tenantId,
    tenantMembershipId: user.tenantMembershipId,
  });
  if (!snapshot) return { id: { in: [] } };

  if (isCustomerWorkspaceOnly(snapshot)) {
    return snapshot.customerEntityId
      ? { id: snapshot.customerEntityId }
      : { id: { in: [] } };
  }

  // System override can read all customer entities.
  if (snapshot.permissionCodes.includes("policy.override")) {
    return null;
  }

  const agentOrgIds = uniqueScopeRefs(snapshot.scopes, "agent");
  const clientOrgIds = uniqueScopeRefs(snapshot.scopes, "client");
  const clauses: Prisma.CustomerEntityWhereInput[] = [];

  if (snapshot.customerEntityId) {
    clauses.push({ id: snapshot.customerEntityId });
  }
  if (agentOrgIds.length > 0 || clientOrgIds.length > 0) {
    const orgIds = Array.from(new Set([...agentOrgIds, ...clientOrgIds]));
    clauses.push({
      orders: {
        some: {
          OR: [{ ownerOrgId: { in: orgIds } }, { assignedOrgId: { in: orgIds } }],
        },
      },
    });
  }

  // If user has customer read/write permissions at company scope but no direct
  // customer linkage yet, do not collapse to empty.
  const hasCustomerPermission =
    snapshot.permissionCodes.includes("customers.read") ||
    snapshot.permissionCodes.includes("customers.write");
  const hasOrgScope = snapshot.scopes.some((item) =>
    item.scopeType === "company" ||
    item.scopeType === "branch" ||
    item.scopeType === "agent" ||
    item.scopeType === "pickup_point" ||
    item.scopeType === "carrier" ||
    item.scopeType === "client",
  );
  if (hasCustomerPermission && hasOrgScope) {
    return null;
  }

  return orWhere<Prisma.CustomerEntityWhereInput>(clauses) ?? { id: { in: [] } };
}

export async function buildOrganizationScopeWhere(
  user: AuthUser,
): Promise<Prisma.OrganizationWhereInput | null> {
  const snapshot = await loadAccessSnapshot({
    userId: user.id,
    membershipId: user.membershipId,
    companyMembershipId: user.companyMembershipId,
    companyId: user.companyId,
    tenantId: user.tenantId,
    tenantMembershipId: user.tenantMembershipId,
  });
  if (!snapshot) return { id: { in: [] } };

  if (snapshot.permissionCodes.includes("policy.override")) {
    return null;
  }

  const scopedOrgIds = collectOrganizationScopeIds(snapshot.scopes);
  const seedIds =
    scopedOrgIds.length > 0
      ? scopedOrgIds
      : snapshot.companyId
        ? [snapshot.companyId]
        : [];
  const expandedIds = await expandOrganizationScopeIds(seedIds);
  if (expandedIds.length === 0) {
    return { id: { in: [] } };
  }
  return { id: { in: expandedIds } };
}

