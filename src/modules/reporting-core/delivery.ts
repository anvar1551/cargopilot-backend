import { Prisma } from "@prisma/client";
/** Exact canonical final-delivery provenance shared by Overview and Performance. */
export function verifiedDeliveriesFrom() {
  return Prisma.sql`    FROM "OrderCustodyAction" c JOIN scoped o ON o.id=c."orderId" AND o."tenantId"=c."tenantId" AND o."ownerOrgId"=c."companyId"
    JOIN "Tracking" t ON t.id=c."trackingId" AND t."orderId"=c."orderId" AND t.status='delivered'
    JOIN "OrderCustodyAction" previous ON previous.id=c."previousEventId" AND previous."orderId"=c."orderId"
      AND previous."tenantId"=c."tenantId" AND previous."companyId"=c."companyId" AND previous.phase='last-mile'
      AND previous."driverMembershipId"=c."companyMembershipId" AND previous."driverUserId"=c."actorUserId"
    WHERE c.action='deliver' AND c.phase='delivered'
      AND EXISTS(SELECT 1 FROM "ProofSubmission" proof WHERE proof."submissionId"=c.intent->>'proofSubmissionId'
        AND proof."orderId"=c."orderId" AND proof."tenantId"=c."tenantId" AND proof."companyId"=c."companyId"
        AND proof."userId"=c."actorUserId" AND proof."companyMembershipId"=c."companyMembershipId"
        AND proof."tenantMembershipId"=c."tenantMembershipId" AND proof.stage='delivery' AND proof.state='confirmed'
        AND proof."createdAt">previous."createdAt")
      AND EXISTS(SELECT 1 FROM "OrderCustodyParcel" cp WHERE cp."actionId"=c.id AND cp."orderId"=c."orderId")
`;
}
