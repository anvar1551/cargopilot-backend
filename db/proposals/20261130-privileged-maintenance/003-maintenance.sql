-- v1 -> v2 additive proposal. Disposable installation ONLY in this batch.
BEGIN;
ALTER TABLE identity_security.user_state ADD COLUMN maintenance_state text NOT NULL DEFAULT 'clear' CHECK(maintenance_state IN('clear','repair','recovery'));
ALTER TABLE identity_security.user_state ADD COLUMN maintenance_version integer NOT NULL DEFAULT 1 CHECK(maintenance_version>0);
ALTER TABLE identity_security.user_state ADD COLUMN privileged_profile text CHECK(privileged_profile IN('operator','owner'));
ALTER TABLE company_control.schema_version DROP CONSTRAINT schema_version_version_check;
UPDATE company_control.schema_version SET version=2;
ALTER TABLE company_control.schema_version ADD CHECK(version=2);
ALTER TABLE company_control.session DROP CONSTRAINT session_realm_check;
ALTER TABLE company_control.session ADD CHECK(realm IN('bootstrap','invitation','platform','owner','maintenance','maintenance_entry'));
ALTER TABLE company_control.mail DROP CONSTRAINT mail_purpose_check;
ALTER TABLE company_control.mail ADD CHECK(purpose IN('owner.invitation','owner.email.verify','owner.accepted','operator.accepted','authenticator.quarantined','authenticator.restored'));
CREATE TABLE company_control.credential_policy(
 user_id uuid PRIMARY KEY REFERENCES identity_security.user_state,
 profile text NOT NULL CHECK(profile IN('operator','owner')), version integer NOT NULL CHECK(version>0),
 keys text[] NOT NULL CHECK(cardinality(keys) BETWEEN 1 AND 2), backup_totp uuid,
 CHECK((profile='operator' AND cardinality(keys)=2 AND backup_totp IS NULL) OR
 (profile='owner' AND (cardinality(keys)=2 OR backup_totp IS NOT NULL)))
);
CREATE TABLE company_control.policy_history(
 user_id uuid NOT NULL REFERENCES identity_security.user_state,version integer NOT NULL,
 profile text NOT NULL, keys text[] NOT NULL,backup_totp uuid,operation_id uuid,
 review_reference text,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),PRIMARY KEY(user_id,version)
);
CREATE TABLE company_control.maintenance_intent(
 id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES company_control.credential_policy,
 operation_id uuid NOT NULL UNIQUE, kind text NOT NULL CHECK(kind IN('repair','recovery')),
 profile text NOT NULL CHECK(profile IN('operator','owner')), company_id uuid REFERENCES company_control.company,
 target_id text,reason text NOT NULL CHECK(length(reason) BETWEEN 8 AND 500),policy_version integer NOT NULL,
 fingerprint text NOT NULL,authorizing_proof uuid REFERENCES company_control.approval,
 recovery_code_id uuid REFERENCES identity_security.recovery_code,
 phase text NOT NULL DEFAULT 'prepared' CHECK(phase IN('prepared','quarantined','complete','expired')),
 new_code_set uuid REFERENCES identity_security.code_set,expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK((kind='repair' AND target_id IS NOT NULL AND authorizing_proof IS NOT NULL) OR
 (kind='recovery' AND target_id IS NULL AND recovery_code_id IS NOT NULL)),
 CHECK(expires_at<=created_at+interval '31 minutes'),UNIQUE(id,user_id)
);
CREATE UNIQUE INDEX one_quarantined_intent ON company_control.maintenance_intent(user_id) WHERE phase='quarantined';
CREATE TABLE company_control.staged_credential(
 id text PRIMARY KEY,intent_id uuid NOT NULL,user_id uuid NOT NULL,public_key bytea NOT NULL,counter bigint NOT NULL CHECK(counter>=0),
 rp text NOT NULL,transports jsonb NOT NULL,backup_eligible boolean NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(intent_id,user_id) REFERENCES company_control.maintenance_intent(id,user_id)
);
CREATE TABLE company_control.maintenance_proof(
 id uuid PRIMARY KEY,intent_id uuid NOT NULL,user_id uuid NOT NULL,session_id uuid NOT NULL,
 version integer NOT NULL,credential_id text NOT NULL,purpose text NOT NULL CHECK(purpose IN('codes','complete')),
 fingerprint text NOT NULL,expires_at timestamptz NOT NULL,consumed_at timestamptz,
 FOREIGN KEY(intent_id,user_id) REFERENCES company_control.maintenance_intent(id,user_id),
 FOREIGN KEY(session_id,user_id) REFERENCES identity_security.session(id,user_id)
);
CREATE TABLE company_control.maintenance_review(
 id uuid PRIMARY KEY,intent_id uuid NOT NULL,user_id uuid NOT NULL,version integer NOT NULL,
 reviewer_id text NOT NULL,reviewer_user uuid NOT NULL,public_key_fingerprint text NOT NULL,
 fingerprint text NOT NULL,payload jsonb NOT NULL,signature text NOT NULL,expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),CHECK(reviewer_user<>user_id),
 FOREIGN KEY(intent_id,user_id) REFERENCES company_control.maintenance_intent(id,user_id)
);
CREATE TABLE company_control.recovery_throttle(user_id uuid PRIMARY KEY REFERENCES identity_security.user_state,
 failures integer NOT NULL DEFAULT 0,window_started timestamptz NOT NULL DEFAULT clock_timestamp());
CREATE TRIGGER policy_history_immutable BEFORE UPDATE OR DELETE ON company_control.policy_history FOR EACH ROW EXECUTE FUNCTION company_control.immutable();
CREATE TRIGGER policy_history_no_truncate BEFORE TRUNCATE ON company_control.policy_history FOR EACH STATEMENT EXECUTE FUNCTION company_control.immutable();
CREATE TRIGGER maintenance_review_immutable BEFORE UPDATE OR DELETE ON company_control.maintenance_review FOR EACH ROW EXECUTE FUNCTION company_control.immutable();
CREATE TRIGGER maintenance_review_no_truncate BEFORE TRUNCATE ON company_control.maintenance_review FOR EACH STATEMENT EXECUTE FUNCTION company_control.immutable();

CREATE FUNCTION company_control.initial_policy() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE subject uuid; p text; k text[]; b uuid; v integer;
BEGIN
 subject=CASE WHEN TG_TABLE_NAME='operator' THEN NEW.user_id ELSE NEW.user_id END;
 p=CASE WHEN TG_TABLE_NAME='operator' THEN 'operator' ELSE 'owner' END;
 SELECT version INTO v FROM company_control.credential_policy WHERE user_id=subject FOR UPDATE;
 IF v IS NOT NULL THEN
  IF p='owner' OR EXISTS(SELECT 1 FROM company_control.credential_policy WHERE user_id=subject AND profile='operator') THEN RETURN NEW; END IF;
 END IF;
 IF p='operator' THEN
  SELECT array_agg(a.id ORDER BY a.id) INTO k FROM identity_security.authenticator a JOIN company_control.installation i ON i.intended_user=a.user_id
  WHERE a.user_id=subject AND a.enabled AND i.hardware_keys ? encode(sha256(convert_to(replace(encode(a.public_key,'base64'),chr(10),''),'UTF8')),'hex');
  IF cardinality(k) IS DISTINCT FROM 2 THEN RAISE EXCEPTION 'Two initial reviewed keys required';END IF;
 ELSE
  SELECT array_agg(id ORDER BY id) INTO k FROM(SELECT id FROM identity_security.authenticator WHERE user_id=subject AND enabled ORDER BY id LIMIT 2) q;
  IF cardinality(k)=1 THEN SELECT id INTO b FROM identity_security.totp_factor WHERE user_id=subject AND state='active' ORDER BY id LIMIT 1;END IF;
 END IF;
 v=COALESCE(v,0)+1;
 INSERT INTO company_control.credential_policy VALUES(subject,p,v,k,b)
 ON CONFLICT(user_id) DO UPDATE SET profile=EXCLUDED.profile,version=EXCLUDED.version,keys=EXCLUDED.keys,backup_totp=EXCLUDED.backup_totp;
 INSERT INTO company_control.policy_history(user_id,version,profile,keys,backup_totp) VALUES(subject,v,p,k,b);
 UPDATE identity_security.user_state SET privileged_profile=p WHERE user_id=subject;
 RETURN NEW;
END $$;
CREATE TRIGGER operator_initial_policy AFTER INSERT ON company_control.operator FOR EACH ROW EXECUTE FUNCTION company_control.initial_policy();
CREATE TRIGGER owner_initial_policy AFTER INSERT ON company_control.owner FOR EACH ROW EXECUTE FUNCTION company_control.initial_policy();
-- v1 accepted authority requires explicit validated upgrade; never infer/backfill from labels.
DO $$ BEGIN IF EXISTS(SELECT 1 FROM company_control.operator) OR EXISTS(SELECT 1 FROM company_control.owner)
 THEN RAISE EXCEPTION 'Accepted v1 authority requires a separately reviewed policy adoption';END IF;END $$;

CREATE OR REPLACE FUNCTION company_control.pinned_hardware_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN IF OLD.enabled AND NOT NEW.enabled AND EXISTS(SELECT 1 FROM company_control.credential_policy p WHERE p.user_id=OLD.user_id AND OLD.id=ANY(p.keys))
 AND NOT EXISTS(SELECT 1 FROM company_control.maintenance_intent i JOIN identity_security.user_state u ON u.user_id=i.user_id
  WHERE i.user_id=OLD.user_id AND i.phase='quarantined' AND u.maintenance_state<>'clear'
  AND i.policy_version=(SELECT version FROM company_control.credential_policy WHERE user_id=OLD.user_id)
  AND (i.kind='recovery' OR i.target_id=OLD.id)) THEN RAISE EXCEPTION 'Privileged replacement required';END IF;RETURN NEW;END $$;
CREATE FUNCTION company_control.pinned_totp_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN IF OLD.state='active' AND NEW.state<>'active' AND EXISTS(SELECT 1 FROM company_control.credential_policy p WHERE p.user_id=OLD.user_id AND p.backup_totp=OLD.id)
 AND NOT EXISTS(SELECT 1 FROM company_control.maintenance_intent i JOIN identity_security.user_state u ON u.user_id=i.user_id WHERE i.user_id=OLD.user_id AND i.phase='quarantined' AND i.kind='recovery' AND u.maintenance_state='recovery')
 THEN RAISE EXCEPTION 'Privileged backup replacement required';END IF;RETURN NEW;END $$;
CREATE TRIGGER control_pinned_totp BEFORE UPDATE OF state ON identity_security.totp_factor FOR EACH ROW EXECUTE FUNCTION company_control.pinned_totp_guard();
CREATE FUNCTION company_control.business_maintenance_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN IF NEW."revokedAt" IS NULL AND EXISTS(SELECT 1 FROM identity_security.user_state WHERE user_id=NEW."userId" AND maintenance_state<>'clear')
 THEN RAISE EXCEPTION 'Identity maintenance admission denied';END IF;RETURN NEW;END $$;
CREATE TRIGGER business_maintenance_guard BEFORE INSERT OR UPDATE ON public."UserRefreshSession" FOR EACH ROW EXECUTE FUNCTION company_control.business_maintenance_guard();
CREATE FUNCTION company_control.expire_maintenance(subject uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN UPDATE company_control.maintenance_intent SET phase='expired' WHERE user_id=subject AND phase='quarantined' AND expires_at<=clock_timestamp();END $$;
CREATE FUNCTION company_control.enter_maintenance(intent uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE i company_control.maintenance_intent%ROWTYPE; p company_control.credential_policy%ROWTYPE;
BEGIN
 SELECT * INTO STRICT i FROM company_control.maintenance_intent WHERE id=intent FOR UPDATE;
 SELECT * INTO STRICT p FROM company_control.credential_policy WHERE user_id=i.user_id FOR UPDATE;
 IF i.phase<>'prepared' OR i.expires_at<=clock_timestamp() OR p.version<>i.policy_version OR p.profile<>i.profile THEN RAISE EXCEPTION 'Maintenance version conflict';END IF;
 IF i.kind='repair' THEN
  IF NOT(i.target_id=ANY(p.keys)) OR NOT EXISTS(SELECT 1 FROM company_control.approval a JOIN identity_security.session s ON s.id=a.session_id
   WHERE a.id=i.authorizing_proof AND a.user_id=i.user_id AND a.consumed_at IS NOT NULL AND a.expires_at>clock_timestamp()
   AND a.fingerprint=i.fingerprint AND a.credential_id=ANY(p.keys) AND a.credential_id<>i.target_id AND s.revoked_at IS NULL
   AND s.version=(SELECT security_version FROM identity_security.user_state WHERE user_id=i.user_id)) THEN RAISE EXCEPTION 'Surviving-key approval required';END IF;
 ELSE
  IF NOT EXISTS(SELECT 1 FROM identity_security.recovery_code r JOIN identity_security.code_set c ON c.id=r.set_id WHERE r.id=i.recovery_code_id AND r.user_id=i.user_id AND r.consumed_at IS NOT NULL AND c.acknowledged_at IS NOT NULL AND c.revoked_at IS NULL) THEN RAISE EXCEPTION 'Recovery-code proof required';END IF;
 END IF;
 UPDATE company_control.maintenance_intent SET phase='quarantined' WHERE id=i.id;
 UPDATE identity_security.user_state SET maintenance_state=i.kind,maintenance_version=maintenance_version+1,security_version=security_version+1 WHERE user_id=i.user_id;
 UPDATE identity_security.authenticator SET enabled=false WHERE user_id=i.user_id AND (i.kind='recovery' OR id=i.target_id);
 IF i.kind='recovery' THEN UPDATE identity_security.totp_factor SET state='retired' WHERE user_id=i.user_id AND state IN('pending','active');END IF;
END $$;
-- Completion is one transaction with the app-verified, exact action proofs. No grant/owner updates.
CREATE FUNCTION company_control.publish_maintenance(intent uuid,p_session uuid,proof_ids uuid[],review uuid,action_fp text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE i company_control.maintenance_intent%ROWTYPE;p company_control.credential_policy%ROWTYPE;s identity_security.session%ROWTYPE;
 k text[];b uuid;fp text;r company_control.maintenance_review%ROWTYPE;
BEGIN
 SELECT * INTO STRICT i FROM company_control.maintenance_intent WHERE id=intent FOR UPDATE;
 SELECT * INTO STRICT p FROM company_control.credential_policy WHERE user_id=i.user_id FOR UPDATE;
 SELECT * INTO STRICT s FROM identity_security.session WHERE id=p_session AND user_id=i.user_id FOR UPDATE;
 IF i.phase<>'quarantined' OR i.expires_at<=clock_timestamp() OR p.version<>i.policy_version OR s.revoked_at IS NOT NULL OR s.expires_at<=clock_timestamp()
 OR s.version<>(SELECT security_version FROM identity_security.user_state WHERE user_id=i.user_id)
 OR NOT EXISTS(SELECT 1 FROM company_control.session WHERE id=s.id AND realm='maintenance' AND binding=i.id) THEN RAISE EXCEPTION 'Maintenance context invalid';END IF;
 IF p.profile='operator' AND NOT EXISTS(SELECT 1 FROM company_control.operator WHERE user_id=i.user_id AND revoked_at IS NULL) THEN RAISE EXCEPTION 'Authority revoked';END IF;
 IF p.profile='owner' AND NOT EXISTS(SELECT 1 FROM company_control.owner o JOIN company_control.company c ON c.id=o.company_id WHERE o.user_id=i.user_id AND o.company_id=i.company_id AND c.state='active') THEN RAISE EXCEPTION 'Owner context invalid';END IF;
 SELECT array_agg(id ORDER BY id) INTO k FROM company_control.staged_credential WHERE intent_id=i.id;
 IF i.kind='repair' THEN
  IF cardinality(k) IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'One replacement required';END IF;
  k=array_cat(k,ARRAY(SELECT x FROM unnest(p.keys) x WHERE x<>i.target_id));b=p.backup_totp;
 ELSE IF cardinality(k) IS DISTINCT FROM 2 THEN RAISE EXCEPTION 'Two replacement credentials required';END IF;END IF;
 IF p.profile='operator' AND (cardinality(k)<>2 OR EXISTS(SELECT 1 FROM company_control.staged_credential WHERE intent_id=i.id AND backup_eligible)) THEN RAISE EXCEPTION 'Independent device-bound operator keys required';END IF;
 SELECT * INTO STRICT r FROM company_control.maintenance_review WHERE id=review AND intent_id=i.id AND user_id=i.user_id AND version=s.version AND expires_at>clock_timestamp();
 IF r.fingerprint<>action_fp OR r.fingerprint<>(SELECT fingerprint FROM company_control.maintenance_proof WHERE id=proof_ids[1]) THEN RAISE EXCEPTION 'Review/action mismatch';END IF;
 fp=r.fingerprint;
 IF cardinality(proof_ids)<>cardinality(k) OR EXISTS(SELECT 1 FROM unnest(k) key WHERE NOT EXISTS(
  SELECT 1 FROM company_control.maintenance_proof x WHERE x.id=ANY(proof_ids) AND x.intent_id=i.id AND x.user_id=i.user_id AND x.session_id=s.id AND x.version=s.version
   AND x.purpose='complete' AND x.credential_id=key AND x.fingerprint=fp AND x.consumed_at IS NULL AND x.expires_at>clock_timestamp())) THEN RAISE EXCEPTION 'Exact current-key approvals required';END IF;
 IF NOT EXISTS(SELECT 1 FROM identity_security.code_set c WHERE c.id=i.new_code_set AND c.user_id=i.user_id AND c.session_id=s.id AND c.version=s.version AND c.acknowledged_at IS NOT NULL AND c.revoked_at IS NULL
 AND EXISTS(SELECT 1 FROM identity_security.recovery_code z WHERE z.set_id=c.id AND z.consumed_at IS NULL)) THEN RAISE EXCEPTION 'Saved replacement codes required';END IF;
 INSERT INTO identity_security.authenticator(id,user_id,public_key,counter,rp,transports) SELECT id,user_id,public_key,counter,rp,transports FROM company_control.staged_credential WHERE intent_id=i.id;
 UPDATE company_control.credential_policy SET version=version+1,keys=k,backup_totp=b WHERE user_id=i.user_id;
 INSERT INTO company_control.policy_history(user_id,version,profile,keys,backup_totp,operation_id,review_reference) VALUES(i.user_id,p.version+1,p.profile,k,b,i.operation_id,r.reviewer_id||':'||r.id::text);
 UPDATE identity_security.code_set SET revoked_at=clock_timestamp() WHERE user_id=i.user_id AND id<>i.new_code_set AND revoked_at IS NULL;
 UPDATE company_control.maintenance_proof SET consumed_at=clock_timestamp() WHERE id=ANY(proof_ids);
 UPDATE company_control.maintenance_intent SET phase='complete' WHERE id=i.id;
 UPDATE identity_security.user_state SET maintenance_state='clear',maintenance_version=maintenance_version+1,security_version=security_version+1 WHERE user_id=i.user_id;
END $$;
REVOKE ALL ON ALL TABLES IN SCHEMA company_control FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA company_control FROM PUBLIC;
GRANT SELECT ON company_control.credential_policy,company_control.policy_history TO cp_control_runtime;
GRANT SELECT,INSERT ON company_control.maintenance_intent,company_control.maintenance_review TO cp_control_runtime;
GRANT UPDATE(new_code_set) ON company_control.maintenance_intent TO cp_control_runtime;
GRANT SELECT,INSERT ON company_control.staged_credential TO cp_control_runtime;
GRANT UPDATE(counter) ON company_control.staged_credential TO cp_control_runtime;
GRANT SELECT,INSERT ON company_control.maintenance_proof TO cp_control_runtime;
GRANT UPDATE(consumed_at) ON company_control.maintenance_proof TO cp_control_runtime;
GRANT SELECT,INSERT,UPDATE ON company_control.recovery_throttle TO cp_control_runtime;
GRANT EXECUTE ON FUNCTION company_control.expire_maintenance(uuid),company_control.enter_maintenance(uuid),company_control.publish_maintenance(uuid,uuid,uuid[],uuid,text) TO cp_control_runtime;
COMMIT;
