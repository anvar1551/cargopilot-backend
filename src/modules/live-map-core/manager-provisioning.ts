import { randomUUID } from "crypto";
import { z } from "zod";
import type { Prisma, PrismaClient } from "@prisma/client";
import { companyMembershipPrimitives as members } from "../identity-access/application/company-delegation";
import { authenticateControlledOperatorPermit } from "../identity-access/application/tenant-onboarding";
import { canonicalHash, uuid } from "../orders-core/receiving/policy";
import { orderError, type OrderActor } from "../orders-core/shared";
import {
  LOCATION_PROFILES,
  LocationProfile,
  requireLocationInstalled,
} from "./manager-access";
import {requireAcceptedDriver} from "../identity-access/application/driver-eligibility";
import {linehaulIdentity} from "../linehaul-core/access";
export const LOCATION_DELEGATION_REVISION = "location-delegation.v1";
const profile = z.enum(
  Object.keys(LOCATION_PROFILES) as [LocationProfile, ...LocationProfile[]],
);
const drivers = z
  .array(uuid)
  .min(1)
  .max(100)
  .refine((v) => new Set(v).size === v.length)
  .transform((v) => v.sort());
const ownerIntent = z
  .object({
    operationId: uuid,
    profileRevision: z.literal(LOCATION_DELEGATION_REVISION),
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
      .max(3)
      .transform((v) => [...new Set(v)].sort()),
    driverMembershipIds: drivers,
    reason: z.string().trim().min(10).max(500),
  })
  .strict();
export function normalizeLocationDelegationIntent(raw: unknown) {
  const intent = ownerIntent.parse(raw);
  return {
    intent,
    fingerprint: canonicalHash({
      contract: LOCATION_DELEGATION_REVISION,
      intent,
    }),
  };
}
/** CLI/installation-owner entry point. Never signs, chooses keys or edits a registry. */
export async function authorizeLocationDelegation(
  db: PrismaClient,
  args: { intent: unknown; permit: unknown; signature: string },
) {
  const { intent: v, fingerprint } = normalizeLocationDelegationIntent(
    args.intent,
  );
  const authenticate = () =>
    authenticateControlledOperatorPermit(
      args.permit,
      args.signature,
      v.operationId,
      fingerprint,
      LOCATION_DELEGATION_REVISION,
    );
  authenticate();
  return db.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`location-owner:${v.operationId}`},0))::text`;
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
      >`SELECT id,revision,"permitFingerprint" FROM "LocationDelegationCeiling" WHERE "membershipId"=${m.id}::uuid AND "tenantId"=${m.tenantId}::uuid AND "companyId"=${m.companyId}::uuid ORDER BY revision DESC LIMIT 1`;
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
      if(v.enabled) for (const id of v.driverMembershipIds) await requireAcceptedDriver(tx,{tenantId:m.tenantId,companyId:m.companyId},id,undefined,'drivers.telemetry');
      const revision = (old[0]?.revision ?? 0) + 1;
      await tx.$executeRaw`INSERT INTO "LocationDelegationCeiling"(id,"tenantId","companyId","membershipId",revision,profiles,"driverMembershipIds","permitFingerprint","acceptedAt","baseAuthorizationVersion",enabled,"delegationRole",intent,"operatorId","keyFingerprint") VALUES(${v.operationId}::uuid,${m.tenantId}::uuid,${m.companyId}::uuid,${m.id}::uuid,${revision},${v.profiles}::text[],${v.driverMembershipIds}::uuid[],${fingerprint},clock_timestamp(),${m.authorizationVersion},${v.enabled},${v.delegationRole},${JSON.stringify(v)}::jsonb,${operator.operatorId},${operator.keyFingerprint})`;
      return { operationId: v.operationId, revision };
    },
    { maxWait: 3000, timeout: 15000 },
  );
}
export async function currentLocationCeiling(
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
      driverMembershipIds: string[];
    }[]
  >`SELECT id,enabled,"baseAuthorizationVersion","delegationRole",profiles,"driverMembershipIds" FROM "LocationDelegationCeiling" WHERE "membershipId"=${membershipId}::uuid AND "tenantId"=${tenantId}::uuid AND "companyId"=${companyId}::uuid ORDER BY revision DESC LIMIT 1`;
  const c = rows[0];
  if (!c?.enabled || c.baseAuthorizationVersion !== m.authorizationVersion)
    throw orderError(
      "Current signed location delegation authority required",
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
    driverMembershipIds: drivers,
    expectedVersion: z.number().int().positive(),
    reason: z.string().trim().min(10).max(500),
  })
  .strict();
export async function mutateLocationAccess(
  db: PrismaClient,
  requested: OrderActor,
  raw: unknown,
) {
  const v = actionSchema.parse(raw),
    hash = canonicalHash(v),
    ctx = members.context(requested as any);
  return db.$transaction(
    async (tx) => {
      await requireLocationInstalled(tx);
      // Same deterministic membership locks for proposal, approval, acceptance, owner edits and revocation.
      const hints = await tx.$queryRaw<
        { actorMembershipId: string }[]
      >`SELECT "actorMembershipId" FROM "LocationAccessAction" WHERE "tenantId"=${ctx.tenantId}::uuid AND "companyId"=${ctx.companyId}::uuid AND "targetMembershipId"=${v.targetMembershipId}::uuid AND id IN (${v.proposalId}::uuid,${v.approvalId}::uuid)`;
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
      let ceiling: Awaited<ReturnType<typeof currentLocationCeiling>> | null =
        null;
      if (v.action !== "accept") {
        ceiling = await currentLocationCeiling(
          tx,
          a.companyMembershipId!,
          a.tenantId!,
          a.companyId!,
        );
        if (
          !ceiling.profiles.includes(v.profile) ||
          v.driverMembershipIds.some((id) => !ceiling!.driverMembershipIds.includes(id))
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
      >`SELECT "intentHash","actorMembershipId",result FROM "LocationAccessAction" WHERE id=${v.operationId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid`;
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
            driverMembershipIds: string[];
            expectedVersion: number;
            result: any;
          }[]
        >`SELECT id,"actorMembershipId",profile,"driverMembershipIds","expectedVersion",result FROM "LocationAccessAction" WHERE id=${v.proposalId}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "targetMembershipId"=${target.id}::uuid AND action='propose'`;
        const proposal = rows[0];
        if (
          !proposal ||
          proposal.profile !== v.profile ||
          JSON.stringify(proposal.driverMembershipIds) !==
            JSON.stringify(v.driverMembershipIds) ||
          proposal.expectedVersion !== v.expectedVersion
        )
          throw orderError("Exact current proposal required", 409);
        const maker = await currentLocationCeiling(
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
          >`SELECT id,"actorMembershipId",result FROM "LocationAccessAction" WHERE "proposalId"=${proposal.id}::uuid AND "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "targetMembershipId"=${target.id}::uuid AND action='approve' AND id=${v.approvalId}::uuid`;
          const approval = approvals[0];
          if (!approval) throw orderError("Independent approval required", 403);
          const checker = await currentLocationCeiling(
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
          >`SELECT id FROM "LocationAccessGrant" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "membershipId"=${target.id}::uuid AND profile=${v.profile} AND "revokedAt" IS NULL FOR UPDATE`;
          if (prior.length)
            throw orderError(
              "Explicitly revoke the existing supplement before replacement",
              409,
            );
        }
      }
      if(v.action!=="revoke") for (const id of v.driverMembershipIds) await requireAcceptedDriver(tx,{tenantId:a.tenantId!,companyId:a.companyId!},id,undefined,'drivers.telemetry');
      if (v.action === "accept") {
        const codes = LOCATION_PROFILES[v.profile];
        if (
          (await tx.permission.count({
            where: { key: { in: [...codes] } },
          })) !== codes.length
        )
          throw orderError(
            "Location capability catalog registration is required",
            503,
          );

      }
      if (v.action === "revoke") {
        const existing = await tx.$queryRaw<
          { driverMembershipIds: string[] }[]
        >`SELECT "driverMembershipIds" FROM "LocationAccessGrant" WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "membershipId"=${target.id}::uuid AND profile=${v.profile} AND "revokedAt" IS NULL FOR UPDATE`;
        if (
          existing.length !== 1 ||
          JSON.stringify(existing[0].driverMembershipIds) !==
            JSON.stringify(v.driverMembershipIds)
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
        driverMembershipIds: v.driverMembershipIds,
        ceilingId: ceiling?.id ?? null,
        makerCeilingId: makerId,
        checkerCeilingId: checkerId,
        approvalId,
        proposalId: v.proposalId,
        companyMembershipId: target.id,
      };
      await tx.$executeRaw`INSERT INTO "LocationAccessAction"(id,"tenantId","companyId","actorMembershipId","targetMembershipId","proposalId",action,profile,"driverMembershipIds","expectedVersion","intentHash",result) VALUES(${v.operationId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${a.companyMembershipId}::uuid,${target.id}::uuid,${v.proposalId}::uuid,${v.action},${v.profile},${v.driverMembershipIds}::uuid[],${v.expectedVersion},${hash},${JSON.stringify(result)}::jsonb)`;
      if (v.action === "accept")
        await tx.$executeRaw`INSERT INTO "LocationAccessGrant"(id,"tenantId","companyId","membershipId","acceptedActionId",profile,"driverMembershipIds","authorityVersion") VALUES(${randomUUID()}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${target.id}::uuid,${v.operationId}::uuid,${v.profile},${v.driverMembershipIds}::uuid[],${target.authorizationVersion})`;
      if (v.action === "revoke")
        await tx.$executeRaw`UPDATE "LocationAccessGrant" SET "revokedAt"=clock_timestamp() WHERE "tenantId"=${a.tenantId}::uuid AND "companyId"=${a.companyId}::uuid AND "membershipId"=${target.id}::uuid AND profile=${v.profile} AND "revokedAt" IS NULL`;
      return result;
    },
    { maxWait: 3000, timeout: 15000 },
  );
}
