import { requireAcceptedDriver } from "../identity-access/application/driver-eligibility";
import { randomUUID } from "crypto";
import { z } from "zod";
import type { Prisma, PrismaClient } from "@prisma/client";
import { companyMembershipPrimitives as members } from "../identity-access/application/company-delegation";
import { authenticateControlledOperatorPermit } from "../identity-access/application/tenant-onboarding";
import { canonicalHash, uuid } from "../orders-core/receiving/policy";
import { orderError, type OrderActor } from "../orders-core/shared";
import {
  LINEHAUL_PROFILES,
  LinehaulProfile,
  linehaulIdentity,
  requireLinehaulInstalled,
} from "./access";
export const LINEHAUL_DELEGATION_REVISION = "linehaul-delegation.v1";
const profile = z.enum(
  Object.keys(LINEHAUL_PROFILES) as [LinehaulProfile, ...LinehaulProfile[]],
);
const warehouses = z
  .array(uuid)
  .min(1)
  .max(20)
  .refine((v) => new Set(v).size === v.length)
  .transform((v) => v.sort());
const ownerIntent = z
  .object({
    operationId: uuid,
    profileRevision: z.literal(LINEHAUL_DELEGATION_REVISION),
    tenantId: uuid,
    companyId: uuid,
    membershipId: uuid,
    userId: uuid,
    tenantMembershipId: uuid,
    expectedBaseAuthorizationVersion: z.number().int().positive(),
    expectedCeilingId: uuid.nullable(),
    delegationRole: z.enum(["maker", "checker"]),
    enabled: z.boolean(),
    profiles: z
      .array(profile)
      .min(1)
      .max(4)
      .transform((v) => [...new Set(v)].sort()),
    warehouseIds: warehouses,
    reason: z.string().trim().min(10).max(500),
  })
  .strict();
export function normalizeLinehaulDelegationIntent(raw: unknown) {
  const intent = ownerIntent.parse(raw);
  return {
    intent,
    fingerprint: canonicalHash({
      contract: LINEHAUL_DELEGATION_REVISION,
      intent,
    }),
  };
}
/** CLI/installation-owner entry point. Never signs, chooses keys or edits a registry. */
export async function authorizeLinehaulDelegation(
  db: PrismaClient,
  args: { intent: unknown; permit: unknown; signature: string },
) {
  const { intent: v, fingerprint } = normalizeLinehaulDelegationIntent(
    args.intent,
  );
  const authenticate = () =>
    authenticateControlledOperatorPermit(
      args.permit,
      args.signature,
      v.operationId,
      fingerprint,
      LINEHAUL_DELEGATION_REVISION,
    );
  authenticate();
  return db.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`linehaul-owner:${v.operationId}`},0))::text`;
      const m = await members.member(tx, v.membershipId, true),
        operator = authenticate();
      if (
        m.userId !== v.userId ||
        m.tenantId !== v.tenantId ||
        m.companyId !== v.companyId ||
        m.tenantMembershipId !== v.tenantMembershipId
      )
        throw orderError("Owner intent membership/context changed", 403);
      const old = await tx.$queryRaw<
        { id: string; revision: number; permitFingerprint: string }[]
      >`SELECT id,revision,"permitFingerprint" FROM "LinehaulDelegationCeiling" WHERE "membershipId"=${m.id}::uuid AND "tenantId"=${m.tenantId}::uuid AND "companyId"=${m.companyId}::uuid ORDER BY revision DESC LIMIT 1`;
      if (old[0]?.id === v.operationId) {
        if (old[0].permitFingerprint !== fingerprint)
          throw orderError("Owner operation conflict", 409);
        return { operationId: v.operationId, revision: old[0].revision };
      }
      if (
        (old[0]?.id ?? null) !== v.expectedCeilingId ||
        m.authorizationVersion !== v.expectedBaseAuthorizationVersion
      )
        throw orderError("Reviewed owner authority changed", 409);
      if (
        (await tx.warehouse.count({
          where: { id: { in: v.warehouseIds }, tenantId: m.tenantId },
        })) !== v.warehouseIds.length
      )
        throw orderError("Owned warehouse scopes required", 403);
      const revision = (old[0]?.revision ?? 0) + 1;
      await tx.$executeRaw`INSERT INTO "LinehaulDelegationCeiling"(id,"tenantId","companyId","membershipId",revision,profiles,"warehouseIds","permitFingerprint","acceptedAt","baseAuthorizationVersion",enabled,"delegationRole",intent,"operatorId","keyFingerprint") VALUES(${v.operationId}::uuid,${m.tenantId}::uuid,${m.companyId}::uuid,${m.id}::uuid,${revision},${v.profiles}::text[],${v.warehouseIds}::uuid[],${fingerprint},clock_timestamp(),${m.authorizationVersion},${v.enabled},${v.delegationRole},${JSON.stringify(v)}::jsonb,${operator.operatorId},${operator.keyFingerprint})`;
      return { operationId: v.operationId, revision };
    },
    { maxWait: 3000, timeout: 15000 },
  );
}
export async function currentLinehaulCeiling(
  tx: Prisma.TransactionClient,
  membershipId: string,
  tenantId: string,
  companyId: string,
) {
  const m = await members.member(tx, membershipId);
  if (m.tenantId !== tenantId || m.companyId !== companyId)
    throw orderError("Delegation company mismatch", 403);
  const rows = await tx.$queryRaw<
    {
      id: string;
      enabled: boolean;
      baseAuthorizationVersion: number;
      delegationRole: string;
      profiles: string[];
      warehouseIds: string[];
    }[]
  >`SELECT id,enabled,"baseAuthorizationVersion","delegationRole",profiles,"warehouseIds" FROM "LinehaulDelegationCeiling" WHERE "membershipId"=${membershipId}::uuid AND "tenantId"=${tenantId}::uuid AND "companyId"=${companyId}::uuid ORDER BY revision DESC LIMIT 1`;
  const c = rows[0];
  if (!c?.enabled || c.baseAuthorizationVersion !== m.authorizationVersion)
    throw orderError(
      "Current signed linehaul delegation authority required",
      403,
    );
  return c;
}
const actionSchema = z
  .object({
    operationId: uuid,
    action: z.enum(["propose", "approve", "accept", "revoke"]),
    targetMembershipId: uuid,
    proposalId: uuid.nullable(),
    approvalId: uuid.nullable(),
    profile,
    warehouseIds: warehouses,
    expectedVersion: z.number().int().positive(),
    reason: z.string().trim().min(10).max(500),
  })
  .strict();
export async function mutateLinehaulAccess(
  db: PrismaClient,
  requested: OrderActor,
  raw: unknown,
) {
  const v = actionSchema.parse(raw),
    hash = canonicalHash(v),
    ctx = members.context(requested as any);
  return db.$transaction(
    async (tx) => {
      await requireLinehaulInstalled(tx);
      // Same deterministic membership locks for proposal, approval, acceptance, owner edits and revocation.
      const hints = await tx.$queryRaw<
        { actorMembershipId: string }[]
      >`SELECT "actorMembershipId" FROM "LinehaulAccessAction" WHERE "tenantId"=${ctx.tenantId}::uuid AND "companyId"=${ctx.companyId}::uuid AND "targetMembershipId"=${v.targetMembershipId}::uuid AND id IN (${v.proposalId}::uuid,${v.approvalId}::uuid)`;
      for (const id of [
        ...new Set([
          requested.companyMembershipId!,
          v.targetMembershipId,
          ...hints.map((h) => h.actorMembershipId),
        ]),
      ].sort())
        await tx.$queryRaw`SELECT id FROM "CompanyMembership" WHERE id=${uuid.parse(id)}::uuid AND "tenantId"=${ctx.tenantId}::uuid AND "companyId"=${ctx.companyId}::uuid FOR UPDATE`;
      if (
        !(await tx.companyMembership.findFirst({
          where: {
            id: v.targetMembershipId,
            tenantId: ctx.tenantId,
            companyId: ctx.companyId,
          },
          select: { id: true },
        }))
      )
        throw orderError("Selected company target required", 403);
      const a = await linehaulIdentity(tx, requested),
        target = await members.member(tx, v.targetMembershipId);
      if (target.tenantId !== a.tenantId || target.companyId !== a.companyId)
        throw orderError("Selected company target required", 403);
      let ceiling: Awaited<ReturnType<typeof currentLinehaulCeiling>> | null =
        null;
      if (v.action !== "accept") {
        ceiling = await currentLinehaulCeiling(
          tx,
          a.companyMembershipId!,
          a.tenantId!,
          a.companyId!,
        );
        if (
          !ceiling.profiles.includes(v.profile) ||
          v.warehouseIds.some((id) => !ceiling!.warehouseIds.includes(id))
        )
          throw orderError("Exact delegation ceiling required", 403);
        if (
          (v.action === "propose" && ceiling.delegationRole !== "maker") ||
          (v.action === "approve" && ceiling.delegationRole !== "checker")
        )
          throw orderError("Separate named maker/checker required", 403);
      } else if (a.companyMembershipId !== target.id)
        throw orderError("Recipient must personally accept", 403);
      const retry = await tx.$queryRaw<
        {
          intentHash: string;
          actorMembershipId: string;
          result: Prisma.JsonValue;
        }[]
      >`SELECT "intentHash","actorMembershipId",result FROM "LinehaulAccessAction" WHERE id=${v.operationId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`;
      if (retry[0]) {
        if (
          retry[0].intentHash !== hash ||
          retry[0].actorMembershipId !== a.companyMembershipId
        )
          throw orderError("Access operation conflict", 409);
        return retry[0].result;
      }
      if (target.authorizationVersion !== v.expectedVersion)
        throw orderError("Recipient authority changed", 409);
      let makerId: string | null = null,
        checkerId: string | null = null,
        approvalId: string | null = null;
      if (v.action === "approve" || v.action === "accept") {
        const rows = await tx.$queryRaw<
          {
            id: string;
            actorMembershipId: string;
            profile: string;
            warehouseIds: string[];
            expectedVersion: number;
            result: any;
          }[]
        >`SELECT id,"actorMembershipId",profile,"warehouseIds","expectedVersion",result FROM "LinehaulAccessAction" WHERE id=${v.proposalId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "targetMembershipId"=${target.id}::uuid AND action='propose'`;
        const proposal = rows[0];
        if (
          !proposal ||
          proposal.profile !== v.profile ||
          JSON.stringify(proposal.warehouseIds) !==
            JSON.stringify(v.warehouseIds) ||
          proposal.expectedVersion !== v.expectedVersion
        )
          throw orderError("Exact current proposal required", 409);
        const maker = await currentLinehaulCeiling(
          tx,
          proposal.actorMembershipId,
          a.tenantId!,
          a.companyId!,
        );
        makerId = maker.id;
        if (
          maker.delegationRole !== "maker" ||
          maker.id !== proposal.result.ceilingId
        )
          throw orderError("Proposal maker authority changed", 403);
        const makerMember = await members.member(
          tx,
          proposal.actorMembershipId,
        );
        if (
          v.action === "approve" &&
          (makerMember.userId === a.id ||
            target.userId === a.id ||
            target.userId === makerMember.userId)
        )
          throw orderError(
            "Independent maker, checker and recipient required",
            403,
          );
        if (v.action === "accept") {
          const approvals = await tx.$queryRaw<
            { id: string; actorMembershipId: string; result: any }[]
          >`SELECT id,"actorMembershipId",result FROM "LinehaulAccessAction" WHERE "proposalId"=${proposal.id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "targetMembershipId"=${target.id}::uuid AND action='approve' AND id=${v.approvalId}::uuid`;
          const approval = approvals[0];
          if (!approval) throw orderError("Independent approval required", 403);
          const checker = await currentLinehaulCeiling(
            tx,
            approval.actorMembershipId,
            a.tenantId!,
            a.companyId!,
          );
          checkerId = checker.id;
          approvalId = approval.id;
          const checkMember = await members.member(
            tx,
            approval.actorMembershipId,
          );
          if (
            checker.id !== approval.result.ceilingId ||
            checker.delegationRole !== "checker" ||
            checkMember.userId === makerMember.userId ||
            target.userId === makerMember.userId ||
            target.userId === checkMember.userId
          )
            throw orderError("Current independent approval required", 403);
          const prior = await tx.$queryRaw<
            { id: string }[]
          >`SELECT id FROM "LinehaulAccessGrant" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "membershipId"=${target.id}::uuid AND "revokedAt" IS NULL FOR UPDATE`;
          if (prior.length)
            throw orderError(
              "Explicitly revoke the existing supplement before replacement",
              409,
            );
        }
      }
      if (
        (await tx.warehouse.count({
          where: { tenantId: a.tenantId!, id: { in: v.warehouseIds } },
        })) !== v.warehouseIds.length
      )
        throw orderError("Owned exact warehouses required", 403);
      if (v.action === "accept") {
        const codes = LINEHAUL_PROFILES[v.profile];
        if (
          (await tx.permission.count({
            where: { key: { in: [...codes] } },
          })) !== codes.length
        )
          throw orderError(
            "Linehaul capability catalog registration is required",
            503,
          );
        if (v.profile === "linehaul-driver.v1")
          await requireAcceptedDriver(
            tx,
            { tenantId: a.tenantId!, companyId: a.companyId! },
            target.id,
            "linehaul",
            "shipment.custody.transport-accept",
          );
        if (
          v.profile === "linehaul-warehouse.v1" &&
          (!members.keys(target).includes("shipment.view") ||
            v.warehouseIds.some(
              (id) =>
                !target.scopes.some(
                  (s) => s.scopeType === "warehouse" && s.scopeRefId === id,
                ),
            ))
        )
          throw orderError(
            "Existing exact warehouse read scope required before acceptance",
            403,
          );
      }
      if (v.action === "revoke") {
        const existing = await tx.$queryRaw<
          { warehouseIds: string[] }[]
        >`SELECT "warehouseIds" FROM "LinehaulAccessGrant" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "membershipId"=${target.id}::uuid AND profile=${v.profile} AND "revokedAt" IS NULL FOR UPDATE`;
        if (
          existing.length !== 1 ||
          JSON.stringify(existing[0].warehouseIds) !==
            JSON.stringify(v.warehouseIds)
        )
          throw orderError(
            "Exact current grant scope required for revocation",
            409,
          );
      }
      const result = {
        reason: v.reason,
        operationId: v.operationId,
        action: v.action,
        profile: v.profile,
        warehouseIds: v.warehouseIds,
        ceilingId: ceiling?.id ?? null,
        makerCeilingId: makerId,
        checkerCeilingId: checkerId,
        approvalId,
        proposalId: v.proposalId,
        companyMembershipId: target.id,
      };
      await tx.$executeRaw`INSERT INTO "LinehaulAccessAction"(id,"tenantId","companyId","actorMembershipId","targetMembershipId","proposalId",action,profile,"warehouseIds","expectedVersion","intentHash",result) VALUES(${v.operationId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${a.companyMembershipId}::uuid,${target.id}::uuid,${v.proposalId}::uuid,${v.action},${v.profile},${v.warehouseIds}::uuid[],${v.expectedVersion},${hash},${JSON.stringify(result)}::jsonb)`;
      if (v.action === "accept")
        await tx.$executeRaw`INSERT INTO "LinehaulAccessGrant"(id,"tenantId","companyId","membershipId","acceptedActionId",profile,"warehouseIds","authorityVersion") VALUES(${randomUUID()}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${target.id}::uuid,${v.operationId}::uuid,${v.profile},${v.warehouseIds}::uuid[],${target.authorizationVersion})`;
      if (v.action === "revoke")
        await tx.$executeRaw`UPDATE "LinehaulAccessGrant" SET "revokedAt"=clock_timestamp() WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "membershipId"=${target.id}::uuid AND profile=${v.profile} AND "revokedAt" IS NULL`;
      return result;
    },
    { maxWait: 3000, timeout: 15000 },
  );
}
