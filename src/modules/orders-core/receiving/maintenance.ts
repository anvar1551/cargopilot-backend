import { randomUUID } from "crypto";
import prisma from "../../../config/prismaClient";
import { eligibleIncidentMember, type Incident } from "./service";
import { escalationStages } from "./policy";
import { receivingInstalled } from "./guard";
/** PostgreSQL is the scheduler authority. Restart catches up from persisted deadlines, not timer memory. */
export async function maintainWarehouseIncidents(now = new Date()) {
  if (!(await receivingInstalled(prisma))) return 0;
  const candidates = await prisma.$queryRaw<
    Incident[]
  >`SELECT * FROM "WarehouseIncident" WHERE status='open' ORDER BY "lastCheckedAt",id LIMIT 100`;
  let count = 0;
  for (const candidate of candidates)
    await prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<
        Incident[]
      >`SELECT * FROM "WarehouseIncident" WHERE id=${candidate.id}::uuid AND status='open' FOR UPDATE SKIP LOCKED`;
      const c = locked[0];
      if (!c) return;
      await tx.$executeRaw`UPDATE "WarehouseIncident" SET "lastCheckedAt"=${now} WHERE id=${c.id}::uuid`;
      const stages = escalationStages(
        c.originalDueAt,
        c.followUpAt,
        c.firstOverdueAt,
        now,
      );
      if (stages.length && !c.firstOverdueAt)
        await tx.$executeRaw`UPDATE "WarehouseIncident" SET "firstOverdueAt"=LEAST("originalDueAt","followUpAt") WHERE id=${c.id}::uuid`;
      const reviewers = await tx.companyMembership.findMany({
        where: {
          tenantId: c.tenantId,
          companyId: c.companyId,
          status: "active",
          scopes: {
            some: { scopeType: "warehouse", scopeRefId: c.warehouseId },
          },
          roles: {
            some: {
              role: {
                rolePermissions: {
                  some: { permission: { key: "warehouse.incident.review" } },
                },
              },
            },
          },
        },
        select: { id: true },
        take: 100,
      });
      const recipients = [
        await eligibleIncidentMember(tx, c, c.ownerMembershipId, c.warehouseId),
        await eligibleIncidentMember(
          tx,
          c,
          c.fallbackMembershipId,
          c.warehouseId,
        ),
        ...(await Promise.all(
          reviewers.map((m) =>
            eligibleIncidentMember(
              tx,
              c,
              m.id,
              c.warehouseId,
              "warehouse.incident.review",
            ),
          ),
        )),
      ];
      for (const stage of ["opened", ...stages])
        for (const member of recipients) {
          if (!member) continue;
          const exists = await tx.$queryRaw<
            { found: number }[]
          >`SELECT 1 AS found FROM "WarehouseIncidentNotice" WHERE "incidentId"=${c.id}::uuid AND stage=${stage} AND "recipientMembershipId"=${member.id}::uuid`;
          if (exists.length) continue;
          const notification = await tx.userNotification.create({
            data: {
              tenantId: c.tenantId,
              companyId: c.companyId,
              companyMembershipId: member.id,
              userId: member.userId,
              type: "order",
              title:
                stage === "opened"
                  ? "Warehouse incident needs attention"
                  : stage === "due"
                    ? "Warehouse follow-up due"
                    : "Warehouse incident overdue",
              body: "Review the scoped warehouse Open issues queue.",
              orderId: c.orderId,
              data: {
                warehouseIncidentId: c.id,
                warehouseId: c.warehouseId,
                stage,
              },
            },
          });
          await tx.$executeRaw`INSERT INTO "WarehouseIncidentNotice"("incidentId",stage,"recipientMembershipId","notificationId") VALUES(${c.id}::uuid,${stage},${member.id}::uuid,${notification.id}::uuid)`;
          count++;
        }
    });
  return count;
}
let running = false,
  started = false;
export function startWarehouseIncidentMonitor() {
  if (started) return;
  started = true;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await maintainWarehouseIncidents();
    } catch {
      console.error("[warehouse-incidents] follow-up processing unavailable");
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => {
    void run();
  }, 60000);
  timer.unref();
  void run();
}
