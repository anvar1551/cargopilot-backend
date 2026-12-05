BEGIN;
ALTER TABLE identity_security.notification DROP CONSTRAINT notification_state_check;
ALTER TABLE identity_security.notification ADD CONSTRAINT notification_state_check CHECK(state IN('queued','sending','delivered-to-test-sink','accepted-by-mail-server','failed'));
ALTER TABLE identity_security.session ADD COLUMN replaced_by_session_id uuid REFERENCES identity_security.session(id);
ALTER TABLE identity_security.security_receipt DROP CONSTRAINT security_receipt_kind_check;
ALTER TABLE identity_security.security_receipt ADD CONSTRAINT security_receipt_kind_check CHECK(kind IN('totp.add','passkey.add','passkey.replace','factor.remove','codes.regenerate','recovery.start','recovery.finish'));
ALTER TABLE public."UserRefreshSession"
 ADD COLUMN "authenticationTime" timestamptz,
 ADD COLUMN "authenticationMethods" text[],
 ADD COLUMN "identitySecurityVersion" integer,
 ADD COLUMN "credentialStamp" text,
 ADD COLUMN "absoluteExpiresAt" timestamptz,
 ADD COLUMN "idleExpiresAt" timestamptz;
ALTER TABLE public."UserRefreshSession" ADD CONSTRAINT identity_assurance_complete CHECK(
 ("authenticationTime" IS NULL AND "authenticationMethods" IS NULL AND "identitySecurityVersion" IS NULL AND "credentialStamp" IS NULL AND "absoluteExpiresAt" IS NULL AND "idleExpiresAt" IS NULL)
 OR ("authenticationTime" IS NOT NULL AND "authenticationMethods" IS NOT NULL AND "identitySecurityVersion" IS NOT NULL AND "identitySecurityVersion">0 AND "credentialStamp" IS NOT NULL AND "absoluteExpiresAt" IS NOT NULL AND "idleExpiresAt" IS NOT NULL));
-- Existing sessions have no trustworthy recorded MFA assurance. Cut over by explicit reauthentication,
-- never by assigning MFA or recreating a previously revoked session.
UPDATE public."UserRefreshSession" SET "revokedAt"=clock_timestamp() WHERE "revokedAt" IS NULL;
INSERT INTO identity_security.user_state(user_id,email,verified_at)
 SELECT u.id,lower(u.email),v."verifiedAt" FROM public."User" u LEFT JOIN public."UserSecurityEmail" v ON v."userId"=u.id AND v.email=u.email
 ON CONFLICT(user_id) DO NOTHING;
ALTER TABLE public."User" ADD CONSTRAINT user_identity_state_required FOREIGN KEY(id) REFERENCES identity_security.user_state(user_id) DEFERRABLE INITIALLY DEFERRED;
CREATE FUNCTION identity_security.create_identity_state() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN INSERT INTO identity_security.user_state(user_id,email) VALUES(NEW.id,lower(NEW.email)); RETURN NEW; END $$;
CREATE TRIGGER identity_state_created AFTER INSERT ON public."User" FOR EACH ROW EXECUTE FUNCTION identity_security.create_identity_state();
CREATE FUNCTION identity_security.policy_version() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN IF NEW.required_mfa IS DISTINCT FROM OLD.required_mfa THEN NEW.security_version=OLD.security_version+1; END IF; RETURN NEW; END $$;
CREATE TRIGGER identity_policy_version BEFORE UPDATE ON identity_security.user_state FOR EACH ROW EXECUTE FUNCTION identity_security.policy_version();
CREATE FUNCTION identity_security.invalidate_identity() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF NEW.security_version IS DISTINCT FROM OLD.security_version THEN
  UPDATE public."UserRefreshSession" SET "revokedAt"=clock_timestamp() WHERE "userId"=NEW.user_id AND "revokedAt" IS NULL;
  UPDATE identity_security.session SET revoked_at=clock_timestamp() WHERE user_id=NEW.user_id AND revoked_at IS NULL;
 END IF;RETURN NEW;
END $$;
CREATE TRIGGER identity_invalidated AFTER UPDATE ON identity_security.user_state FOR EACH ROW EXECUTE FUNCTION identity_security.invalidate_identity();
CREATE FUNCTION identity_security.credential_changed() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF NEW.password IS DISTINCT FROM OLD.password OR NEW.email IS DISTINCT FROM OLD.email THEN
  UPDATE identity_security.user_state SET security_version=security_version+1,email=lower(NEW.email),
   verified_at=CASE WHEN NEW.email IS DISTINCT FROM OLD.email THEN NULL ELSE verified_at END WHERE user_id=NEW.id;
 END IF;RETURN NEW;
END $$;
CREATE TRIGGER identity_credentials_changed AFTER UPDATE OF password,email ON public."User" FOR EACH ROW EXECUTE FUNCTION identity_security.credential_changed();
CREATE FUNCTION identity_security.enforce_business_assurance() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE s public."UserRefreshSession"%ROWTYPE; policy identity_security.user_state%ROWTYPE; stamp text;
BEGIN
 SELECT * INTO s FROM public."UserRefreshSession" WHERE id=NEW.id;
 IF s."revokedAt" IS NOT NULL THEN RETURN NULL; END IF;
 SELECT * INTO STRICT policy FROM identity_security.user_state WHERE user_id=s."userId" FOR SHARE;
 IF NOT policy.required_mfa AND s."authenticationTime" IS NULL THEN RETURN NULL; END IF;
 SELECT encode(sha256(convert_to(password,'UTF8')),'hex') INTO stamp FROM public."User" WHERE id=s."userId";
 IF s."authenticationTime" IS NULL OR s."authenticationMethods" IS NULL OR s."identitySecurityVersion" IS NULL OR s."credentialStamp" IS NULL
  OR s."absoluteExpiresAt" IS NULL OR s."idleExpiresAt" IS NULL OR s."authenticationTime">clock_timestamp()+interval '5 seconds'
  OR s."identitySecurityVersion"<>policy.security_version OR s."credentialStamp"<>stamp
  OR cardinality(s."authenticationMethods")=0 OR array_position(s."authenticationMethods",NULL) IS NOT NULL
  OR NOT (s."authenticationMethods"<@ARRAY['pwd','totp','webauthn']::text[])
  OR NOT ('pwd'=ANY(s."authenticationMethods")) OR 'recovery-code'=ANY(s."authenticationMethods")
  OR s."absoluteExpiresAt"<=clock_timestamp() OR s."idleExpiresAt"<=clock_timestamp()
  OR s."expiresAt">LEAST(s."absoluteExpiresAt",s."idleExpiresAt") THEN RAISE EXCEPTION 'IDENTITY_ASSURANCE_REQUIRED'; END IF;
 IF policy.required_mfa AND (NOT ('webauthn'=ANY(s."authenticationMethods") OR 'totp'=ANY(s."authenticationMethods"))
  OR s."absoluteExpiresAt">s."authenticationTime"+interval '8 hours' OR s."idleExpiresAt">clock_timestamp()+interval '30 minutes 5 seconds')
 THEN RAISE EXCEPTION 'MFA_ASSURANCE_REQUIRED'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER identity_business_assurance AFTER INSERT OR UPDATE ON public."UserRefreshSession"
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION identity_security.enforce_business_assurance();
REVOKE ALL ON FUNCTION identity_security.create_identity_state(),identity_security.policy_version(),identity_security.invalidate_identity(),
 identity_security.credential_changed(),identity_security.enforce_business_assurance() FROM PUBLIC;
CREATE TABLE identity_security.schema_version(version integer PRIMARY KEY CHECK(version=3));
INSERT INTO identity_security.schema_version VALUES(3);
COMMIT;
