-- Minimal rights needed by the synthetic business login fixture in the release gate.
-- Production receives its existing reviewed business profile separately.
GRANT USAGE ON SCHEMA public TO cp_native_app;
GRANT SELECT ON public."User", public."Tenant", public."Organization", public."TenantMembership",
  public."CompanyMembership", public."MembershipRole", public."MembershipScope", public."Role",
  public."RolePermission", public."Permission", public."UserRefreshSession" TO cp_native_app;
GRANT UPDATE ("password") ON public."User" TO cp_native_app;
GRANT INSERT ON public."UserRefreshSession", public."CredentialSecurityEvent" TO cp_native_app;
GRANT UPDATE ("revokedAt", "replacedBySessionId", "replacementDepth", "updatedAt") ON public."UserRefreshSession" TO cp_native_app;
GRANT SELECT ("membershipId", "enabled", "userId", "tenantId", "companyId") ON public."CompanyDriverEligibility" TO cp_native_app;
GRANT SELECT ON public."CredentialSecurityEvent" TO cp_native_app;
-- PostgreSQL row-lock privilege for the session revocation context.
GRANT UPDATE (id) ON public."CompanyMembership" TO cp_native_app;
