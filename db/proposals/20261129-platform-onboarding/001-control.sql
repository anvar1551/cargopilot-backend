-- ADDITIVE PROPOSAL. Disposable validation only; no automatic installation.
BEGIN;
CREATE SCHEMA company_control;
REVOKE ALL ON SCHEMA company_control FROM PUBLIC;
CREATE TABLE company_control.schema_version(version integer PRIMARY KEY CHECK(version=1));
INSERT INTO company_control.schema_version VALUES(1);
CREATE INDEX control_canonical_email_lookup ON public."User"(lower(email));
-- Enforce future canonical writes across ALL account writers without backfilling,
-- merging or rejecting installation because of an existing historical collision.
CREATE FUNCTION company_control.canonical_email_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('tenant-onboarding-email:'||lower(NEW.email),0));
 IF EXISTS(SELECT 1 FROM public."User" u WHERE lower(u.email)=lower(NEW.email) AND u.id<>NEW.id)
 THEN RAISE EXCEPTION 'Canonical identity conflict';END IF;RETURN NEW;
END $$;
CREATE TRIGGER control_canonical_email BEFORE INSERT OR UPDATE OF email ON public."User"
 FOR EACH ROW EXECUTE FUNCTION company_control.canonical_email_guard();
CREATE TABLE company_control.installation(
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), environment text NOT NULL,
 authorization_id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
 origin text NOT NULL, rp text NOT NULL, intended_user uuid NOT NULL REFERENCES public."User",
 intended_email text NOT NULL CHECK(intended_email=lower(trim(intended_email))), authorization_digest text NOT NULL UNIQUE,
 hardware_keys jsonb NOT NULL CHECK(jsonb_typeof(hardware_keys)='array' AND jsonb_array_length(hardware_keys)<=2),
 issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL, completed_at timestamptz,
 CHECK(expires_at<=issued_at+interval '30 minutes'),
 CHECK(length(authorization_digest)=64)
);
CREATE TABLE company_control.operator(
 user_id uuid PRIMARY KEY REFERENCES identity_security.user_state,
 singleton boolean NOT NULL DEFAULT true UNIQUE CHECK(singleton),
 accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(), revoked_at timestamptz,
 version integer NOT NULL DEFAULT 1 CHECK(version>0)
);
CREATE TABLE company_control.hardware_review(
 reference text PRIMARY KEY, authorization_id uuid NOT NULL REFERENCES company_control.installation(authorization_id),
 credential_digests jsonb NOT NULL CHECK(jsonb_array_length(credential_digests)=2),
 reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE company_control.company(
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL UNIQUE REFERENCES public."Tenant",
 name text NOT NULL, code text NOT NULL UNIQUE,
 state text NOT NULL DEFAULT 'pending_owner' CHECK(state IN('pending_owner','active')),
 version integer NOT NULL DEFAULT 1 CHECK(version>0), owner_id uuid,
 created_by uuid NOT NULL REFERENCES company_control.operator(user_id), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(tenant_id,id), FOREIGN KEY(tenant_id,id) REFERENCES public."Organization"("tenantId",id),
 CHECK((state='active')=(owner_id IS NOT NULL))
);
CREATE TABLE company_control.invitation(
 id uuid PRIMARY KEY, company_id uuid NOT NULL REFERENCES company_control.company,
 recipient text NOT NULL CHECK(recipient=lower(trim(recipient))), digest text NOT NULL UNIQUE,
 purpose text NOT NULL DEFAULT 'owner.invite.v1' CHECK(purpose='owner.invite.v1'),
 issuer uuid NOT NULL REFERENCES company_control.operator(user_id), company_version integer NOT NULL,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN('pending','cancelled','superseded','accepted')),
 expires_at timestamptz NOT NULL, accepted_by uuid REFERENCES public."User",
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), CHECK(length(digest)=64),
 UNIQUE(company_id,id),CHECK((state='accepted')=(accepted_by IS NOT NULL))
);
CREATE UNIQUE INDEX one_pending_owner_invitation ON company_control.invitation(company_id) WHERE state='pending';
CREATE TABLE company_control.enrollment(
 id uuid PRIMARY KEY, invitation_id uuid NOT NULL REFERENCES company_control.invitation,
 proof_digest text NOT NULL, expires_at timestamptz NOT NULL, consumed_at timestamptz,
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5)
);
CREATE TABLE company_control.owner(
 company_id uuid PRIMARY KEY, tenant_id uuid NOT NULL, user_id uuid NOT NULL REFERENCES public."User",
 tenant_membership_id uuid NOT NULL, company_membership_id uuid NOT NULL UNIQUE,
 invitation_id uuid NOT NULL UNIQUE, accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(company_id,user_id), FOREIGN KEY(tenant_id,company_id) REFERENCES company_control.company(tenant_id,id),
 FOREIGN KEY(company_id,invitation_id) REFERENCES company_control.invitation(company_id,id),
 FOREIGN KEY(tenant_membership_id,user_id,tenant_id) REFERENCES public."TenantMembership"(id,"userId","tenantId"),
 FOREIGN KEY(company_membership_id,user_id,tenant_id,company_id) REFERENCES public."CompanyMembership"(id,"userId","tenantId","companyId")
);
ALTER TABLE company_control.company ADD CONSTRAINT exact_owner FOREIGN KEY(id,owner_id)
 REFERENCES company_control.owner(company_id,user_id) DEFERRABLE INITIALLY DEFERRED;
CREATE TABLE company_control.session(
 id uuid PRIMARY KEY, user_id uuid NOT NULL, realm text NOT NULL CHECK(realm IN('bootstrap','invitation','platform','owner')),
 binding uuid, primary_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 absolute_until timestamptz NOT NULL DEFAULT clock_timestamp()+interval '8 hours',
 idle_until timestamptz NOT NULL DEFAULT clock_timestamp()+interval '30 minutes',
 FOREIGN KEY(id,user_id) REFERENCES identity_security.session(id,user_id)
);
CREATE TABLE company_control.approval(
 id uuid PRIMARY KEY, user_id uuid NOT NULL, session_id uuid NOT NULL REFERENCES company_control.session,
 version integer NOT NULL, fingerprint text NOT NULL, credential_id text NOT NULL,
 expires_at timestamptz NOT NULL, consumed_at timestamptz,
 FOREIGN KEY(credential_id,user_id) REFERENCES identity_security.authenticator(id,user_id),
 FOREIGN KEY(session_id,user_id) REFERENCES identity_security.session(id,user_id)
);
CREATE TABLE company_control.receipt(
 operation_id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES public."User", session_id uuid NOT NULL REFERENCES company_control.session,
 kind text NOT NULL, fingerprint text NOT NULL, result jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX receipt_actor_time ON company_control.receipt(user_id,created_at DESC,operation_id);
CREATE TABLE company_control.mail(
 id uuid PRIMARY KEY, invitation_id uuid REFERENCES company_control.invitation,
 recipient text NOT NULL, purpose text NOT NULL CHECK(purpose IN('owner.invitation','owner.email.verify','owner.accepted','operator.accepted')),
 key_version text NOT NULL, encrypted_payload text NOT NULL,
 state text NOT NULL DEFAULT 'queued' CHECK(state IN('queued','sending','delivered-to-test-sink','accepted-by-mail-server','failed','unconfirmed','cancelled','suppressed')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
 lease_until timestamptz, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(invitation_id,purpose)
);
CREATE INDEX pending_mail ON company_control.mail(state,created_at);
CREATE FUNCTION company_control.immutable() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
 BEGIN RAISE EXCEPTION 'Control receipt is immutable'; END $$;
CREATE TRIGGER receipt_immutable BEFORE UPDATE OR DELETE ON company_control.receipt FOR EACH ROW EXECUTE FUNCTION company_control.immutable();
CREATE TRIGGER receipt_no_truncate BEFORE TRUNCATE ON company_control.receipt FOR EACH STATEMENT EXECUTE FUNCTION company_control.immutable();
CREATE TRIGGER hardware_review_immutable BEFORE UPDATE OR DELETE ON company_control.hardware_review FOR EACH ROW EXECUTE FUNCTION company_control.immutable();
CREATE TRIGGER hardware_review_no_truncate BEFORE TRUNCATE ON company_control.hardware_review FOR EACH STATEMENT EXECUTE FUNCTION company_control.immutable();
CREATE FUNCTION company_control.bootstrap_closed() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN IF OLD.completed_at IS NOT NULL AND NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'Bootstrap permanently completed';END IF;RETURN NEW;END $$;
CREATE TRIGGER bootstrap_closed BEFORE UPDATE ON company_control.installation FOR EACH ROW EXECUTE FUNCTION company_control.bootstrap_closed();
-- Policy changes are available only after the exact accepted authority/receipt exists.
CREATE FUNCTION company_control.require_mfa(subject uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM company_control.receipt r WHERE r.user_id=subject AND r.kind IN('bootstrap.complete','owner.accept'))
 OR NOT (EXISTS(SELECT 1 FROM company_control.operator WHERE user_id=subject AND revoked_at IS NULL)
 OR EXISTS(SELECT 1 FROM company_control.owner WHERE user_id=subject)) THEN RAISE EXCEPTION 'Accepted authority required'; END IF;
 UPDATE identity_security.user_state SET required_mfa=true WHERE user_id=subject AND required_mfa=false;
END $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA company_control FROM PUBLIC;
-- Newly created companies must use the pending/owner lifecycle, including legacy SQL callers.
-- Deferred so company and control rows can be inserted in the same transaction.
CREATE FUNCTION company_control.new_company_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF NEW.type='company' AND NOT EXISTS(SELECT 1 FROM company_control.company WHERE id=NEW.id) THEN
  RAISE EXCEPTION 'Company creation requires control lifecycle'; END IF;RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER company_control_new_company AFTER INSERT ON public."Organization"
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION company_control.new_company_guard();
CREATE CONSTRAINT TRIGGER company_control_promoted_company AFTER UPDATE OF type ON public."Organization"
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN(OLD.type IS DISTINCT FROM NEW.type) EXECUTE FUNCTION company_control.new_company_guard();
CREATE FUNCTION company_control.owner_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM company_control.owner o JOIN company_control.company c ON c.id=o.company_id
  JOIN public."TenantMembership" t ON t.id=o.tenant_membership_id JOIN public."CompanyMembership" m ON m.id=o.company_membership_id
  WHERE t.status<>'active' OR m.status<>'active' OR m."tenantMembershipId"<>t.id OR c.owner_id<>o.user_id OR c.state<>'active')
 THEN RAISE EXCEPTION 'Last-owner authority must remain consistent'; END IF;RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER control_owner_membership AFTER UPDATE ON public."CompanyMembership" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION company_control.owner_guard();
CREATE CONSTRAINT TRIGGER control_owner_tenant_membership AFTER UPDATE ON public."TenantMembership" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION company_control.owner_guard();
CREATE TRIGGER control_owner_immutable BEFORE UPDATE OR DELETE ON company_control.owner FOR EACH ROW EXECUTE FUNCTION company_control.immutable();
-- These newly created memberships are governance-only. Even an older business issuer
-- cannot turn them into a JWT/refresh session. Future business access needs a separate review.
CREATE FUNCTION company_control.no_business_session() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN IF NEW."revokedAt" IS NULL AND EXISTS(SELECT 1 FROM company_control.owner WHERE company_membership_id=NEW."companyMembershipId")
 THEN RAISE EXCEPTION 'Governance membership has no business audience'; END IF;RETURN NEW;END $$;
CREATE TRIGGER control_no_business_session BEFORE INSERT OR UPDATE ON public."UserRefreshSession"
 FOR EACH ROW EXECUTE FUNCTION company_control.no_business_session();
CREATE FUNCTION company_control.pinned_hardware_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN IF OLD.enabled AND NOT NEW.enabled AND EXISTS(
 SELECT 1 FROM company_control.operator o JOIN company_control.installation i ON i.intended_user=o.user_id
 WHERE o.user_id=OLD.user_id AND o.revoked_at IS NULL AND i.hardware_keys ? encode(sha256(convert_to(replace(encode(OLD.public_key,'base64'),chr(10),''),'UTF8')),'hex'))
 THEN RAISE EXCEPTION 'Operator hardware replacement requires independent review';END IF;RETURN NEW;END $$;
CREATE TRIGGER control_pinned_hardware BEFORE UPDATE OF enabled ON identity_security.authenticator
 FOR EACH ROW EXECUTE FUNCTION company_control.pinned_hardware_guard();
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA company_control FROM PUBLIC;
COMMIT;
