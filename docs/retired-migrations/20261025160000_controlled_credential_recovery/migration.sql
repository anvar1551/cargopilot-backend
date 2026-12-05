-- Installation-owner-only recovery receipt. No runtime grants or backfill.
CREATE TABLE "ControlledCredentialRecovery" (
  id uuid PRIMARY KEY,
  "tenantId" uuid NOT NULL,
  "companyId" uuid NOT NULL,
  contract text NOT NULL CHECK (contract = 'local-linehaul-credential-recovery.v1'),
  "operatorId" text NOT NULL CHECK ("operatorId" = 'cargopilot-bootstrap-owner'),
  "keyFingerprint" text NOT NULL CHECK ("keyFingerprint" ~ '^[a-f0-9]{64}$'),
  "intentFingerprint" text NOT NULL CHECK ("intentFingerprint" ~ '^[a-f0-9]{64}$'),
  intent jsonb NOT NULL CHECK (jsonb_typeof(intent) = 'object'),
  result jsonb NOT NULL CHECK (jsonb_typeof(result) = 'object'),
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ControlledCredentialRecovery_tenantId_companyId_fkey"
    FOREIGN KEY ("tenantId", "companyId") REFERENCES "Organization"("tenantId", id)
    ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE INDEX "ControlledCredentialRecovery_tenantId_companyId_createdAt_idx"
  ON "ControlledCredentialRecovery"("tenantId", "companyId", "createdAt");
CREATE FUNCTION "ControlledCredentialRecovery_append_only"() RETURNS trigger
LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Controlled credential recovery receipts are append-only'; END $$;
CREATE TRIGGER "ControlledCredentialRecovery_append_only"
BEFORE UPDATE OR DELETE ON "ControlledCredentialRecovery"
FOR EACH ROW EXECUTE FUNCTION "ControlledCredentialRecovery_append_only"();
