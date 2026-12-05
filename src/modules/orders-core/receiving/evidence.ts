import {tripReporter,type TripReportContext} from "../../linehaul-core/reporting";
import { promises as fs, existsSync } from "fs";
import path from "path";
import { createHash } from "crypto";
import prisma from "../../../config/prismaClient";
import { processProofRaster } from "../proofs/raster-processing";
import {
  requireCustodyActor,
  loadCustodySource,
} from "../domain/custody-access";
import { authorizeParcelRead, requireParcelReader } from "./service";
import { receivingInstalled } from "./guard";
import { uuid } from "./policy";
import { orderError, type OrderActor } from "../shared";
function evidenceDirectory() {
  const directory = process.env.CARGOPILOT_WAREHOUSE_EVIDENCE_DIRECTORY;
  if (!directory || !path.isAbsolute(directory))
    throw orderError("Warehouse evidence storage is not configured", 503);
  const root = path.resolve(directory),
    repo = path.resolve(process.cwd());
  if (root.startsWith("\\\\"))
    throw orderError("A private local evidence directory is required", 503);
  for (let parent = root; ; parent = path.dirname(parent)) {
    if (existsSync(path.join(parent, ".git")))
      throw orderError("Evidence storage must be outside Git", 503);
    if (path.dirname(parent) === parent) break;
  }
  if (root === repo || root.startsWith(repo + path.sep))
    throw orderError("Evidence storage must be outside the repository", 503);
  return root;
}
/** Local storage adapter reuses the existing bounded PNG decoder/normalizer. No provider calls.
 * Production storage is not asserted; a private configured directory is required for local acceptance.
 */
export async function uploadIncidentEvidence(
  requested: OrderActor,
  orderId: string,
  parcelId: string,
  operationId: string,
  buffer: Buffer,
  tripContext?: TripReportContext,
) {
  uuid.parse(orderId);
  uuid.parse(parcelId);
  uuid.parse(operationId);
  const a = tripContext ? await tripReporter(prisma,requested,orderId,tripContext) : await requireCustodyActor(requested, "warehouse.incident.report");
  if(tripContext?.parcelId&&tripContext.parcelId!==parcelId)throw orderError("Exact evidence parcel required",403);
  if (!(await receivingInstalled(prisma)))
    throw orderError("Parcel receiving migration required", 503);
  const source = await loadCustodySource(prisma, a, orderId);
  await authorizeParcelRead(prisma, a, source);
  if (
    !(await prisma.parcel.findFirst({
      where: { id: parcelId, orderId },
      select: { id: true },
    }))
  )
    throw orderError("Owned parcel required", 403);
  const photo = (await processProofRaster(buffer, ["0,0;1,1"])).photo,
    sha256 = createHash("sha256").update(photo).digest("hex"),
    root = evidenceDirectory();
  const file = path.join(root, operationId + ".png");
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  try {
    await fs.writeFile(file, photo, { flag: "wx", mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    const bytes = await fs.readFile(file);
    if (createHash("sha256").update(bytes).digest("hex") !== sha256)
      throw orderError("Evidence operation conflict", 409);
  }
  await prisma.$transaction(async (tx) => {
    if(tripContext)await tripReporter(tx,requested,orderId,tripContext);else await requireCustodyActor(requested, "warehouse.incident.report");
    const old = await tx.$queryRaw<
      {
        sha256: string;
        actorMembershipId: string;
        orderId: string;
        parcelId: string;
      }[]
    >`SELECT sha256,"actorMembershipId","orderId","parcelId" FROM "WarehouseEvidence" WHERE id=${operationId}::uuid`;
    if (old.length) {
      if (
        old[0].sha256 !== sha256 ||
        old[0].actorMembershipId !== a.companyMembershipId ||
        old[0].orderId !== orderId ||
        old[0].parcelId !== parcelId
      )
        throw orderError("Evidence operation conflict", 409);
      return;
    }
    await tx.$executeRaw`INSERT INTO "WarehouseEvidence"(id,"tenantId","companyId","orderId","parcelId","actorMembershipId","storageKey",sha256) VALUES(${operationId}::uuid,${a.tenantId}::uuid,${a.companyId}::uuid,${orderId}::uuid,${parcelId}::uuid,${a.companyMembershipId}::uuid,${operationId + ".png"},${sha256})`;
  });
  return { evidenceId: operationId };
}
export async function readIncidentEvidence(
  requested: OrderActor,
  orderId: string,
  evidenceId: string,
) {
  uuid.parse(orderId);
  uuid.parse(evidenceId);
  const a = await requireParcelReader(requested);
  const source = await loadCustodySource(prisma, a, orderId);
  await authorizeParcelRead(prisma, a, source);
  const evidence = await prisma.$queryRaw<
    {
      storageKey: string;
      sha256: string;
      incidentId: string | null;
      warehouseId: string | null;
      actorMembershipId: string;
    }[]
  >`SELECT e.sha256,e."storageKey",e."incidentId",i."warehouseId",e."actorMembershipId" FROM "WarehouseEvidence" e LEFT JOIN "WarehouseIncident" i ON i.id=e."incidentId" WHERE e.id=${evidenceId}::uuid AND e."orderId"=${orderId}::uuid AND e."tenantId"=${a.tenantId}::uuid AND e."companyId"=${a.companyId}::uuid`;
  const row = evidence[0];
  let inspectionSeal=false;
  if(row&&!row.incidentId&&row.actorMembershipId!==a.companyMembershipId&&(await prisma.$queryRaw<{ok:boolean}[]>`SELECT to_regclass('"HandlingInspectionReview"') IS NOT NULL AS ok`)[0]?.ok){
    let warehouses=a.scopes?.filter(s=>s.scopeType==='warehouse').map(s=>s.scopeRefId)??[];
    if(!a.permissionCodes?.some(p=>['warehouse.incident.report','warehouse.incident.followUp','warehouse.incident.review'].includes(p))){
      try{const reader=await (await import('../../warehouse-handling/access')).requireHandlingActor(prisma,requested,'warehouse.container.read');warehouses=warehouses.filter(id=>reader.warehouseIds.includes(id));}catch{warehouses=[];}
    }
    if(warehouses.length)inspectionSeal=(await prisma.$queryRaw<{ok:boolean}[]>`SELECT EXISTS(SELECT 1 FROM "HandlingInspectionReview" r JOIN "HandlingInspection" i ON i.id=r."inspectionId" AND i."tenantId"=r."tenantId" AND i."companyId"=r."companyId" JOIN "HandlingPreparation" p ON p.id=i."preparationId" JOIN "LinehaulTripStop" stop ON stop.id=p."stopId" AND stop."tripId"=p."tripId" JOIN "WarehouseEvidence" e ON e.id=${evidenceId}::uuid AND e."orderId"=${orderId}::uuid AND e."tenantId"=r."tenantId" AND e."companyId"=r."companyId" JOIN "PackedLoadRevisionParcel" member ON member."revisionId"=i."revisionId" AND member."parcelId"=e."parcelId" AND member."orderId"=e."orderId" WHERE r."tenantId"=${a.tenantId}::uuid AND r."companyId"=${a.companyId}::uuid AND e.id=ANY(r."sealEvidenceIds") AND stop."warehouseId"=ANY(${warehouses}::uuid[])) AS ok`)[0]?.ok===true;
  }

  if (
    !row ||
    row.storageKey !== evidenceId + ".png" ||
    (row.incidentId
      ? !a.scopes?.some(
          (s) =>
            s.scopeType === "warehouse" && s.scopeRefId === row.warehouseId,
        )
      : row.actorMembershipId !== a.companyMembershipId&&!inspectionSeal)
  )
    throw orderError("Scoped evidence required", 403);
  const bytes = await fs.readFile(
    path.join(evidenceDirectory(), row.storageKey),
  );
  if (createHash("sha256").update(bytes).digest("hex") !== row.sha256)
    throw orderError("Evidence integrity verification failed", 409);
  return bytes;
}
