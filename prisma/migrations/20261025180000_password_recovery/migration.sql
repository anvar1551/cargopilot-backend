-- Standard identity-level password recovery. No verification backfill or grants.
-- Retired ControlledCredentialRecovery tables/history, where present, are untouched.
CREATE TABLE "UserSecurityEmail" (
 "userId" uuid PRIMARY KEY REFERENCES "User"(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
 email text NOT NULL CHECK(email=lower(btrim(email))),
 "verifiedAt" timestamp(3) NOT NULL
);
CREATE TABLE "SecurityMailOutbox" (
 id uuid PRIMARY KEY,
 "userId" uuid NOT NULL REFERENCES "User"(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
 email text NOT NULL,
 purpose text NOT NULL CHECK(purpose IN ('password-reset','password-changed')),
 "deliveryMode" text NOT NULL CHECK("deliveryMode" IN ('smtp','local-private')),
 "credentialStamp" text NOT NULL CHECK("credentialStamp" ~ '^[a-f0-9]{64}$'),
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','sending','sent','cancelled','failed')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
 "availableAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "leaseUntil" timestamp(3), "lastErrorCode" text,
 "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "sentAt" timestamp(3),
 UNIQUE(id,"userId")
);
CREATE INDEX "SecurityMailOutbox_state_availableAt_idx" ON "SecurityMailOutbox"(state,"availableAt");
CREATE INDEX "SecurityMailOutbox_userId_purpose_state_idx" ON "SecurityMailOutbox"("userId",purpose,state);
CREATE TABLE "PasswordRecoveryToken" (
 id uuid PRIMARY KEY,
 "userId" uuid NOT NULL REFERENCES "User"(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
 "mailId" uuid NOT NULL,
 email text NOT NULL,
 purpose text NOT NULL CHECK(purpose='password-reset'),
 digest text NOT NULL UNIQUE CHECK(digest ~ '^[a-f0-9]{64}$'),
 "credentialStamp" text NOT NULL CHECK("credentialStamp" ~ '^[a-f0-9]{64}$'),
 "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "expiresAt" timestamp(3) NOT NULL,
 "consumedAt" timestamp(3), "invalidatedAt" timestamp(3),
 CHECK("expiresAt">"createdAt"),
 FOREIGN KEY("mailId","userId") REFERENCES "SecurityMailOutbox"(id,"userId") ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE INDEX "PasswordRecoveryToken_userId_expiresAt_idx" ON "PasswordRecoveryToken"("userId","expiresAt");
CREATE TABLE "PasswordRecoveryAudit" (
 id uuid PRIMARY KEY,
 "userId" uuid NOT NULL REFERENCES "User"(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
 action text NOT NULL CHECK(action IN ('RESET_REQUESTED','PASSWORD_RESET')),
 "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "PasswordRecoveryAudit_userId_createdAt_idx" ON "PasswordRecoveryAudit"("userId","createdAt");
CREATE FUNCTION "PasswordRecoveryAudit_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN RAISE EXCEPTION 'Password recovery audit is append-only'; END $$;
CREATE TRIGGER "PasswordRecoveryAudit_append_only" BEFORE UPDATE OR DELETE ON "PasswordRecoveryAudit"
 FOR EACH ROW EXECUTE FUNCTION "PasswordRecoveryAudit_append_only"();
