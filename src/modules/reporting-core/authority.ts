import type { Prisma } from "@prisma/client";
import type { AppUser } from "../../types/app-user";
import {
  loadAccessSnapshot,
  orderScopeFromSnapshot,
} from "../identity-access/access-control";
import { requireTenantBoundOrderCompanyAuthority } from "../orders-core/domain/company-authority";
import { analyticsOrderScopeSql } from "../analytics-core/application/analyticsScope";
import { reportingError } from "./time";

/** Request-local read-snapshot authority. Never supplied by a client or cached across requests. */
export async function reportingIdentity(
  db: Prisma.TransactionClient,
  requested: AppUser,
) {
  if (
    !requested?.id ||
    requested.membershipId !== requested.companyMembershipId ||
    !requested.tenantId ||
    !requested.companyId ||
    !requested.tenantMembershipId
  )
    throw reportingError("Reporting access unavailable", 403);
  const snapshot = await loadAccessSnapshot(
    {
      userId: requested.id,
      membershipId: requested.membershipId,
      companyMembershipId: requested.companyMembershipId,
      tenantMembershipId: requested.tenantMembershipId,
      tenantId: requested.tenantId,
      companyId: requested.companyId,
      requireFresh: true,
      explicitScopesOnly: true,
    },
    db,
  );
  if (!snapshot) throw reportingError("Reporting access unavailable", 403);
  const actor = { ...snapshot, id: snapshot.userId } as AppUser;
  // The generic snapshot does not establish role ownership. Retain this independent check.
  await requireTenantBoundOrderCompanyAuthority(db, actor, "shipment.view");
  return { actor, snapshot };
}

export async function reportingAuthority(
  db: Prisma.TransactionClient,
  requested: AppUser,
) {
  const { actor, snapshot } = await reportingIdentity(db, requested);
  const where = orderScopeFromSnapshot(snapshot, actor.id, "shipment.view");
  if (JSON.stringify(where).includes("__no_access__"))
    throw reportingError("Reporting scope unavailable", 403);
  return { actor, where, sql: analyticsOrderScopeSql(where) };
}
