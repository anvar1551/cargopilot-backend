import type { Prisma } from "@prisma/client";
import { orderError } from "../shared";
export const offeringAction = (phase: string) =>
  (
    ({
      "pickup-offered": "pickup-offer",
      "transport-offered": "dispatch",
      "last-mile-offered": "last-mile-offer",
    }) as Record<string, string | undefined>
  )[phase];
/** Schema-first rollout. No cancellation is advertised against an older database. */
export async function offerRecoveryAvailable(tx: Prisma.TransactionClient) {
  const rows = await tx.$queryRaw<
    { available: boolean }[]
  >`SELECT EXISTS(SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid WHERE t.typname='CashCollectionEventType' AND e.enumlabel='offer_cancelled') AND EXISTS(SELECT 1 FROM pg_constraint WHERE conname='Custody_recovery_transition' AND conrelid='"OrderCustodyAction"'::regclass) AND EXISTS(SELECT 1 FROM pg_indexes WHERE schemaname=current_schema() AND indexname='RestrictedCashReceipt_one_resolution') AS available`;
  return rows[0]?.available === true;
}
export function requirePendingParcelOffer(
  source: {
    latest: null | {
      id: string;
      phase: string;
      actorUserId: string;
      companyMembershipId: string;
      tenantMembershipId: string;
      warehouseId: string | null;
    };
    order: {
      status: string;
      currentWarehouseId: string | null;
      assignedDriverId: string | null;
    };
  },
  actor: {
    id?: string | null;
    companyMembershipId?: string | null;
    tenantMembershipId?: string | null;
  },
  expected: string | null,
) {
  const p = source.latest,
    o = source.order,
    action = p && offeringAction(p.phase);
  if (!p || !action || p.id !== expected)
    throw orderError(
      "Offer is no longer pending. Refresh to see the confirmed holder; accepted transfers require an authorized return or transfer.",
      409,
    );
  if (
    p.actorUserId !== actor.id ||
    p.companyMembershipId !== actor.companyMembershipId ||
    p.tenantMembershipId !== actor.tenantMembershipId
  )
    throw orderError(
      "Only the current offering holder may cancel this offer",
      403,
    );
  if (
    p.phase === "pickup-offered"
      ? o.status !== "picked_up" ||
        o.currentWarehouseId !== null ||
        o.assignedDriverId !== actor.id
      : o.status !== "at_warehouse" || o.currentWarehouseId !== p.warehouseId
  )
    throw orderError("Current offering custody required", 409);
  return action;
}
