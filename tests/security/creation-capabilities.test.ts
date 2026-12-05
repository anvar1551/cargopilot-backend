jest.mock("../../src/config/prismaClient", () => ({ __esModule: true, default: require("./fixtures").database }));
import { database as db } from "./fixtures";
import { readCreationCapabilities } from "../../src/modules/orders-core/read/creation-capabilities";
const actor: any = { id: "user-a", tenantId: "tenant-a", companyId: "company-a", tenantMembershipId: "tenant-member-a", companyMembershipId: "member-a", membershipId: "member-a" };
beforeEach(() => {
  jest.clearAllMocks();
  db.companyMembership.findFirst.mockResolvedValue({ companyId: actor.companyId, scopes: [{ scopeType: "company", scopeRefId: actor.companyId }], roles: [{ role: { companyId: actor.companyId, isSystem: false, rolePermissions: [{ permission: { key: "shipment.create" } }] } }] });
  db.$queryRaw.mockResolvedValue([{ definition: 'CHECK (("normalizationVersion" = ANY (ARRAY[1, 2])))' }]);
});
it("reports readiness only for the validated installed v2 shape", async () => {
  expect(await readCreationCapabilities(actor)).toMatchObject({ normalizationVersions: [1, 2] });
  for (const rows of [[], [{ definition: 'CHECK ("normalizationVersion" = 1)' }], [{ definition: 'unknown' }]]) { db.$queryRaw.mockResolvedValue(rows); expect(await readCreationCapabilities(actor)).toMatchObject({ normalizationVersions: [1] }); }
});
it("requires active context, permission and company scope before querying installation state", async () => {
  for (const patch of [{ tenantId: null }, { companyId: null }, { membershipId: "another" }]) await expect(readCreationCapabilities({ ...actor, ...patch })).rejects.toMatchObject({ statusCode: 403 });
  db.companyMembership.findFirst.mockResolvedValue(null); await expect(readCreationCapabilities(actor)).rejects.toMatchObject({ statusCode: 403 }); expect(db.$queryRaw).not.toHaveBeenCalled();
});
it("does not report readiness when infrastructure is unavailable", async () => { db.$queryRaw.mockRejectedValue(new Error("Synthetic unavailable database")); await expect(readCreationCapabilities(actor)).rejects.toThrow("unavailable"); });
it("negotiates v3 only after coverage installation and runtime readiness",async()=>{
  const definition=[{definition:'CHECK (("normalizationVersion" = ANY (ARRAY[1, 2, 3])))'}];
  for(const ready of [false,true]){
    db.$queryRaw.mockResolvedValueOnce(definition).mockResolvedValueOnce([{ready}]);
    expect(await readCreationCapabilities(actor)).toMatchObject({normalizationVersions:ready?[1,2,3]:[1,2],deliveryCoverage:ready?"at_creation_v1":"unavailable"});
  }
});
