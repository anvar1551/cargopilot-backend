# Manager delegation — isolated control v3 proposal

1 December 2026. **Not installed in the normal database. No real-authority activation approval is implied.**

Apply order in disposable databases: existing identity/security-mail proposals → company-control001/002 → privileged-maintenance003 → `004-managers.sql` → `005-business-runtime.sql`.004 requires control schema2 and advances it to3 in one transaction. These are reviewed SQL proposals, not automatic Prisma migrations. Existing frozen v1/v2 review bundles remain unchanged.

004 adds three tables: exact owner/company/recipient manager appointments; immutable employee-grant lineage; append-only manager/dependency history. It adds nullable appointment/version columns to `CompanyInvitation`, widens control-session/mail purpose checks and introduces live-authority/admission/capture triggers. Existing invitations and legacy delegations have null lineage and retain their contracts. No business-data backfill, account enrollment, automatic owner/operator or normal manager grant is performed.

The only new appointable profiles are operational-clerk.v1, operational-dispatcher.v1 (exact company) and operational-warehouse.v1 (explicit tenant-owned warehouses, maximum20). An accepted appointment creates exactly membership.invite + membership.delegateOperational authority. It does not confer shipment, finance/cash, driver, location or linehaul privileges. Those sensitive workflows retain their separate proposer/checker/recipient and owner-accepted ceiling requirements. The first version accepts an existing identity with an empty company membership or its own fully revoked manager bridge only; it does not silently adopt existing authority. Changing a ceiling requires revoke/new appointment and fresh consent. Historical employee lineage stays bound to its original appointment and is never revived or reparented. A user with other company roles is rejected rather than overwritten.

Runtime delta:

- `cp_control_runtime`: SELECT/INSERT appointment (no direct UPDATE); SELECT lineage/history; SELECT User.name and Warehouse id/name/tenant metadata; EXECUTE the four read/locking functions and the two narrow acceptance/revocation procedures. PUBLIC has no new table/function access. History UPDATE/DELETE/TRUNCATE is rejected.
- `cp_native_app` in005: USAGE company_control and EXECUTE only manager_context(uuid), manager_admits(uuid), manager_target(uuid,uuid), lock_manager(uuid). No manager publication/revocation, policy mutation, base-role provisioning or authority-table write is granted. Disposable rehearsal substitutes only the synthetic `cp_manager_app` role.

`manager_admits` is authoritative independently of feature flags. A session-write trigger rejects dependent issuance/refresh when the accepted chain is not live. Application admission also fences HTTP and stream rechecks. Owner/manager security-generation or maintenance changes do not silently restore an appointment after recovery. Revocation removes its managed role and affected sessions; separately granted roles/history remain and can be used only after fresh permitted authentication.

## Candidate admission prerequisite

The fail-closed dashboard-session candidate requires the reviewed control
schema and runtime grants before starting the API. Apply the documented
identity, control, maintenance and manager proposals in order. Verify schema
USAGE and EXECUTE on the four manager functions from the actual application
connection. Verify that the application role cannot mutate appointments or
execute the control-role revocation function.

A missing or inaccessible admission function leaves the application unable to
classify the membership. Password admission, session issuance (including MFA
completion and refresh), and access to protected reads and streams must fail
closed in that condition, including for otherwise ordinary memberships.
Leaving the manager UI disabled does not remove this dependency. The database
still decides which ordinary memberships and independent grants are eligible
when the proof is available.

## Installation and rollback boundary

No normal installation command is supplied or executed in this batch. Any later installation requires exact target/role/source/hash preflight, fresh private backup plus disposable restore/key rehearsal, current normal-service inventory, compatible API/dashboard candidates and separate activation approval. New manager control is deliberately supported only with the isolated delivery sink; a production delivery/activation review is still required. The two-device-bound/witness policy remains a real-operator/production gate, never an isolated-development prerequisite.

Containment rollback: stop new manager/control writes, disable their UI/switches, retain004/005, session triggers, receipts, revocations and lineage. Use only a build retaining authoritative manager admission in login/refresh/HTTP/streams. This batch retains a byte-identical compiled API candidate and tests a separate process with management/control disabled: affected admission remains denied and unrelated users remain admitted. The November30 pre-manager binary is **not** a compatible rollback for installed manager chains. Do not DROP the schema/functions, downgrade its version, restore an old snapshot or resurrect sessions to roll back UI behavior. A later contraction requires a separately reviewed migration after all dependent history/authority is accounted for.

See [executed verification and limits](../../../docs/Manager_Delegation_Verification_2026-12-01.md). Exact proposal hashes are recorded in `checksums.sha256`; build/source manifests are retained privately with the disposable evidence.
