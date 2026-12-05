-- Additive control v2 -> v3 proposal. DISPOSABLE installation in this batch only.
BEGIN;
ALTER TABLE company_control.schema_version DROP CONSTRAINT schema_version_version_check;
UPDATE company_control.schema_version SET version=3;
ALTER TABLE company_control.schema_version ADD CHECK(version=3);
ALTER TABLE company_control.session DROP CONSTRAINT session_realm_check;
ALTER TABLE company_control.session ADD CHECK(realm IN('bootstrap','invitation','platform','owner','maintenance','maintenance_entry','manager_invitation','manager'));
ALTER TABLE company_control.mail DROP CONSTRAINT mail_purpose_check;
ALTER TABLE company_control.mail ADD CHECK(purpose IN('owner.invitation','owner.email.verify','owner.accepted','operator.accepted','authenticator.quarantined','authenticator.restored','manager.invitation','manager.accepted','manager.revoked'));
CREATE TABLE company_control.manager_appointment(
 id uuid PRIMARY KEY,operation_id uuid NOT NULL UNIQUE,company_id uuid NOT NULL REFERENCES company_control.company,tenant_id uuid NOT NULL REFERENCES public."Tenant",
 owner_user uuid NOT NULL REFERENCES public."User",owner_security_version integer NOT NULL,
 recipient_user uuid NOT NULL REFERENCES public."User",recipient_email text NOT NULL,
 profiles text[] NOT NULL CHECK(cardinality(profiles) BETWEEN 1 AND 3 AND profiles<@ARRAY['operational-clerk.v1','operational-dispatcher.v1','operational-warehouse.v1']::text[]),
 warehouse_ids uuid[] NOT NULL CHECK(cardinality(warehouse_ids)<=20),token_digest text NOT NULL UNIQUE,
 version integer NOT NULL DEFAULT 1 CHECK(version>0),state text NOT NULL DEFAULT 'pending' CHECK(state IN('pending','accepted','revoked','cancelled')),
 expires_at timestamptz NOT NULL,accepted_at timestamptz,manager_security_version integer,
 membership_id uuid REFERENCES public."CompanyMembership",manager_role_id uuid REFERENCES public."Role",reason text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),CHECK(owner_user<>recipient_user),
 CHECK(NOT('operational-warehouse.v1'=ANY(profiles)) OR cardinality(warehouse_ids)>0),CHECK(expires_at<=created_at+interval '73 hours'),UNIQUE(id,version),UNIQUE(id,membership_id)
);
CREATE UNIQUE INDEX one_live_manager_recipient ON company_control.manager_appointment(company_id,recipient_user) WHERE state IN('pending','accepted');
CREATE UNIQUE INDEX one_accepted_manager_membership ON company_control.manager_appointment(membership_id) WHERE state='accepted';
CREATE FUNCTION company_control.manager_nomination_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM company_control.owner o JOIN company_control.company c ON c.id=o.company_id JOIN identity_security.user_state u ON u.user_id=o.user_id
  JOIN company_control.receipt r ON r.user_id=o.user_id AND r.operation_id=NEW.operation_id AND r.kind='manager.appoint'
  WHERE o.user_id=NEW.owner_user AND o.company_id=NEW.company_id AND o.tenant_id=NEW.tenant_id AND c.state='active' AND c.owner_id=o.user_id
  AND u.required_mfa AND u.maintenance_state='clear' AND u.security_version=NEW.owner_security_version AND r.result->>'appointmentId'=NEW.id::text)
 OR EXISTS(SELECT 1 FROM unnest(NEW.warehouse_ids) x WHERE NOT EXISTS(SELECT 1 FROM public."Warehouse" w WHERE w.id=x AND w."tenantId"=NEW.tenant_id))
 THEN RAISE EXCEPTION 'Exact accepted owner nomination required';END IF;RETURN NEW;
END $$;
CREATE TRIGGER manager_nomination_guard BEFORE INSERT ON company_control.manager_appointment FOR EACH ROW EXECUTE FUNCTION company_control.manager_nomination_guard();
CREATE TABLE company_control.manager_grant(
 membership_id uuid PRIMARY KEY REFERENCES public."CompanyMembership",appointment_id uuid NOT NULL REFERENCES company_control.manager_appointment,
 appointment_version integer NOT NULL,tenant_id uuid NOT NULL,company_id uuid NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE company_control.manager_history(
 id uuid PRIMARY KEY,appointment_id uuid NOT NULL REFERENCES company_control.manager_appointment,kind text NOT NULL,
 target_membership uuid,version integer NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER manager_history_immutable BEFORE UPDATE OR DELETE ON company_control.manager_history FOR EACH ROW EXECUTE FUNCTION company_control.immutable();
CREATE TRIGGER manager_history_no_truncate BEFORE TRUNCATE ON company_control.manager_history FOR EACH STATEMENT EXECUTE FUNCTION company_control.immutable();
ALTER TABLE public."CompanyInvitation" ADD COLUMN "managerAppointmentId" uuid REFERENCES company_control.manager_appointment;
ALTER TABLE public."CompanyInvitation" ADD COLUMN "managerAppointmentVersion" integer;
ALTER TABLE public."CompanyInvitation" ADD CHECK(("managerAppointmentId" IS NULL)=("managerAppointmentVersion" IS NULL));

-- Read-only authority projection. No role label establishes this authority.
CREATE FUNCTION company_control.manager_context(member uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a company_control.manager_appointment%ROWTYPE;live boolean;
BEGIN
 SELECT * INTO a FROM company_control.manager_appointment WHERE membership_id=member ORDER BY (state='accepted') DESC,created_at DESC,id DESC LIMIT 1;
 IF NOT FOUND THEN RETURN jsonb_build_object('managed',false);END IF;
 SELECT a.state='accepted' AND a.version>1 AND a.accepted_at IS NOT NULL AND
  a.owner_security_version=ou.security_version AND ou.required_mfa AND ou.maintenance_state='clear' AND ou.verified_at IS NOT NULL AND lower(op.email)=ou.email
  AND a.manager_security_version=mu.security_version AND mu.required_mfa AND mu.maintenance_state='clear' AND mu.verified_at IS NOT NULL AND mu.email=a.recipient_email AND lower(mp.email)=a.recipient_email
  AND m.status='active' AND tm.status='active' AND t.status='active' AND org."isActive" AND c.state='active' AND c.owner_id=o.user_id
  AND EXISTS(SELECT 1 FROM public."CompanyDelegationAuthority" d WHERE d."membershipId"=a.membership_id AND d.enabled AND d."userId"=a.recipient_user AND d."companyId"=a.company_id AND d."tenantId"=a.tenant_id AND d."warehouseIds"=a.warehouse_ids AND d."ceilingRevision"='operational-delegation.v1')
  AND EXISTS(SELECT 1 FROM public."MembershipRole" mr WHERE mr."membershipId"=a.membership_id AND mr."roleId"=a.manager_role_id)
  AND EXISTS(SELECT 1 FROM public."MembershipScope" ms WHERE ms."membershipId"=a.membership_id AND ms."scopeType"='company' AND ms."scopeRefId"=a.company_id)
  AND (SELECT array_agg(p.key ORDER BY p.key) FROM public."RolePermission" rp JOIN public."Permission" p ON p.id=rp."permissionId" WHERE rp."roleId"=a.manager_role_id)=ARRAY['membership.delegateOperational','membership.invite']::text[]
  INTO live FROM company_control.owner o JOIN company_control.company c ON c.id=o.company_id
  JOIN identity_security.user_state ou ON ou.user_id=o.user_id JOIN public."User" op ON op.id=ou.user_id
  JOIN identity_security.user_state mu ON mu.user_id=a.recipient_user JOIN public."User" mp ON mp.id=mu.user_id
  JOIN public."CompanyMembership" m ON m.id=a.membership_id AND m."userId"=a.recipient_user AND m."tenantId"=a.tenant_id AND m."companyId"=a.company_id
  JOIN public."TenantMembership" tm ON tm.id=m."tenantMembershipId" AND tm."userId"=m."userId" AND tm."tenantId"=m."tenantId"
  JOIN public."Tenant" t ON t.id=a.tenant_id JOIN public."Organization" org ON org.id=a.company_id AND org."tenantId"=t.id
  WHERE o.company_id=a.company_id AND o.tenant_id=a.tenant_id AND o.user_id=a.owner_user;
 RETURN jsonb_build_object('managed',true,'live',COALESCE(live,false),'id',a.id,'version',a.version,'profiles',a.profiles,'warehouseIds',a.warehouse_ids);
END $$;
CREATE FUNCTION company_control.manager_admits(member uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE g company_control.manager_grant%ROWTYPE;a company_control.manager_appointment%ROWTYPE;c jsonb;
BEGIN
 c=company_control.manager_context(member);IF (c->>'managed')::boolean THEN
  IF (c->>'live')::boolean THEN RETURN true;END IF;
  RETURN EXISTS(SELECT 1 FROM company_control.manager_appointment parent WHERE parent.membership_id=member AND parent.state='revoked'
   AND NOT EXISTS(SELECT 1 FROM public."MembershipRole" mr WHERE mr."membershipId"=member AND mr."roleId"=parent.manager_role_id)
   AND EXISTS(SELECT 1 FROM public."MembershipRole" mr WHERE mr."membershipId"=member AND mr."roleId"<>parent.manager_role_id));
 END IF;
 SELECT * INTO g FROM company_control.manager_grant WHERE membership_id=member;IF NOT FOUND THEN RETURN true;END IF;
 SELECT * INTO a FROM company_control.manager_appointment WHERE id=g.appointment_id;c=company_control.manager_context(a.membership_id);
 IF EXISTS(SELECT 1 FROM public."CompanyOperationalGrant" x WHERE x."membershipId"=member AND NOT x.enabled
   AND NOT EXISTS(SELECT 1 FROM public."MembershipRole" mr WHERE mr."membershipId"=member AND mr."roleId"=x."roleId")
   AND EXISTS(SELECT 1 FROM public."MembershipRole" mr WHERE mr."membershipId"=member AND mr."roleId"<>x."roleId")) THEN RETURN true;END IF;
 RETURN COALESCE((c->>'live')::boolean,false) AND a.version=g.appointment_version AND EXISTS(
  SELECT 1 FROM public."CompanyOperationalGrant" x JOIN public."CompanyMembership" m ON m.id=x."membershipId"
  WHERE x."membershipId"=member AND x.enabled AND x."tenantId"=g.tenant_id AND x."companyId"=g.company_id
   AND m."userId"<>a.owner_user AND m."userId"<>a.recipient_user AND x."profileRevision"=ANY(a.profiles) AND x."warehouseIds"<@a.warehouse_ids);
END $$;
-- Acquire before actor/target user or membership locks in all dependent writers.
CREATE FUNCTION company_control.lock_manager(member uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE company uuid;
BEGIN SELECT company_id INTO company FROM company_control.manager_appointment WHERE membership_id=member;
 IF company IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('owner-delegation:'||company::text,0));END IF;END $$;
CREATE FUNCTION company_control.manager_target(manager uuid,target uuid) RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT EXISTS(SELECT 1 FROM company_control.manager_grant g JOIN company_control.manager_appointment a ON a.id=g.appointment_id
  WHERE a.membership_id=manager AND g.membership_id=target AND g.appointment_version=a.version AND COALESCE((company_control.manager_context(manager)->>'live')::boolean,false))
$$;
CREATE FUNCTION company_control.manager_session_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN IF NEW."revokedAt" IS NULL AND NEW."companyMembershipId" IS NOT NULL AND NOT company_control.manager_admits(NEW."companyMembershipId") THEN RAISE EXCEPTION 'Manager dependency admission denied';END IF;RETURN NEW;END $$;
CREATE TRIGGER manager_session_guard BEFORE INSERT OR UPDATE ON public."UserRefreshSession" FOR EACH ROW EXECUTE FUNCTION company_control.manager_session_guard();
CREATE FUNCTION company_control.manager_capture() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a company_control.manager_appointment%ROWTYPE;link company_control.manager_grant%ROWTYPE;raw text;member uuid;profile text;warehouses uuid[];
BEGIN
 raw=current_setting('cargopilot.manager_appointment',true);
 IF TG_TABLE_NAME='CompanyInvitation' THEN
  IF raw IS NULL OR raw='' THEN RETURN NEW;END IF;
  SELECT * INTO STRICT a FROM company_control.manager_appointment WHERE id=raw::uuid;
  IF NOT COALESCE((company_control.manager_context(a.membership_id)->>'live')::boolean,false)
   OR NEW."inviterMembershipId"<>a.membership_id OR NEW."tenantId"<>a.tenant_id OR NEW."companyId"<>a.company_id
   OR NOT(NEW."profileRevision"=ANY(a.profiles)) OR NOT(NEW."warehouseIds"<@a.warehouse_ids) THEN RAISE EXCEPTION 'Manager invitation ceiling denied';END IF;
  NEW."managerAppointmentId"=a.id;NEW."managerAppointmentVersion"=a.version;RETURN NEW;
 END IF;
 SELECT * INTO link FROM company_control.manager_grant WHERE membership_id=NEW."membershipId";
 IF (raw IS NULL OR raw='') AND link.membership_id IS NULL THEN RETURN NEW;END IF;
 -- Definer revocation is allowed only after the parent has become non-live.
 IF NOT NEW.enabled AND link.membership_id IS NOT NULL AND NOT COALESCE((SELECT (company_control.manager_context(parent.membership_id)->>'live')::boolean FROM company_control.manager_appointment parent WHERE parent.id=link.appointment_id),false) THEN RETURN NEW;END IF;
 IF raw IS NULL OR raw='' THEN RAISE EXCEPTION 'Manager lineage context required';END IF;
 SELECT * INTO STRICT a FROM company_control.manager_appointment WHERE id=raw::uuid;
 IF link.membership_id IS NOT NULL AND link.appointment_id<>a.id THEN RAISE EXCEPTION 'Other manager grant denied';END IF;
 IF NOT COALESCE((company_control.manager_context(a.membership_id)->>'live')::boolean,false)
 OR NEW."tenantId"<>a.tenant_id OR NEW."companyId"<>a.company_id OR NOT(NEW."profileRevision"=ANY(a.profiles)) OR NOT(NEW."warehouseIds"<@a.warehouse_ids)
 OR EXISTS(SELECT 1 FROM public."CompanyMembership" m WHERE m.id=NEW."membershipId" AND m."userId" IN(a.owner_user,a.recipient_user))
 THEN RAISE EXCEPTION 'Manager grant ceiling denied';END IF;
 INSERT INTO company_control.manager_grant(membership_id,appointment_id,appointment_version,tenant_id,company_id)
 VALUES(NEW."membershipId",a.id,a.version,a.tenant_id,a.company_id) ON CONFLICT(membership_id) DO NOTHING;
 RETURN NEW;
END $$;
CREATE TRIGGER manager_invitation_capture BEFORE INSERT ON public."CompanyInvitation" FOR EACH ROW EXECUTE FUNCTION company_control.manager_capture();
CREATE TRIGGER manager_grant_capture BEFORE INSERT OR UPDATE ON public."CompanyOperationalGrant" FOR EACH ROW EXECUTE FUNCTION company_control.manager_capture();

CREATE FUNCTION company_control.accept_manager(appointment uuid,proof_session uuid) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a company_control.manager_appointment%ROWTYPE;s identity_security.session%ROWTYPE;tm uuid;cm uuid;role_id uuid;ids uuid[];sv integer;
BEGIN
 SELECT * INTO STRICT a FROM company_control.manager_appointment WHERE id=appointment FOR UPDATE;
 SELECT * INTO STRICT s FROM identity_security.session WHERE id=proof_session AND user_id=a.recipient_user FOR UPDATE;
 IF a.state<>'pending' OR a.expires_at<=clock_timestamp() OR s.stage<>'identity' OR s.revoked_at IS NOT NULL OR s.expires_at<=clock_timestamp() OR s.mfa_at IS NULL
 OR NOT('webauthn'=ANY(s.methods)) OR s.primary_at<clock_timestamp()-interval '5 minutes'
 OR NOT EXISTS(SELECT 1 FROM identity_security.user_state u JOIN public."User" p ON p.id=u.user_id WHERE u.user_id=a.recipient_user AND u.security_version=s.version AND u.verified_at IS NOT NULL AND u.email=a.recipient_email AND lower(p.email)=u.email AND u.maintenance_state='clear')
 OR NOT EXISTS(SELECT 1 FROM company_control.receipt WHERE session_id=s.id AND user_id=s.user_id AND kind='manager.accept' AND result->>'appointmentId'=a.id::text)
 THEN RAISE EXCEPTION 'Manager acceptance proof required';END IF;
 IF EXISTS(SELECT 1 FROM company_control.owner WHERE user_id=a.recipient_user AND company_id=a.company_id) OR EXISTS(SELECT 1 FROM company_control.operator WHERE user_id=a.recipient_user AND revoked_at IS NULL)
 THEN RAISE EXCEPTION 'Governance identity cannot be manager';END IF;
 IF NOT EXISTS(SELECT 1 FROM company_control.owner o JOIN company_control.company c ON c.id=o.company_id JOIN identity_security.user_state u ON u.user_id=o.user_id
 WHERE o.user_id=a.owner_user AND o.company_id=a.company_id AND o.tenant_id=a.tenant_id AND c.state='active' AND u.security_version=a.owner_security_version AND u.required_mfa AND u.maintenance_state='clear') THEN RAISE EXCEPTION 'Owner authority changed';END IF;
 SELECT id INTO tm FROM public."TenantMembership" WHERE "tenantId"=a.tenant_id AND "userId"=a.recipient_user FOR UPDATE;
 IF tm IS NULL THEN tm=gen_random_uuid();INSERT INTO public."TenantMembership"(id,"tenantId","userId",status,"updatedAt") VALUES(tm,a.tenant_id,a.recipient_user,'active',clock_timestamp());
 ELSIF NOT EXISTS(SELECT 1 FROM public."TenantMembership" WHERE id=tm AND status='active') THEN RAISE EXCEPTION 'Inactive tenant membership';END IF;
 SELECT id INTO cm FROM public."CompanyMembership" WHERE "companyId"=a.company_id AND "userId"=a.recipient_user FOR UPDATE;
 IF cm IS NULL THEN cm=gen_random_uuid();INSERT INTO public."CompanyMembership"(id,"tenantId","tenantMembershipId","companyId","userId",status,"updatedAt") VALUES(cm,a.tenant_id,tm,a.company_id,a.recipient_user,'active',clock_timestamp());
 ELSIF EXISTS(SELECT 1 FROM public."MembershipRole" WHERE "membershipId"=cm) OR EXISTS(SELECT 1 FROM public."MembershipScope" WHERE "membershipId"=cm)
 OR EXISTS(SELECT 1 FROM public."CompanyDelegationAuthority" d WHERE d."membershipId"=cm AND (d.enabled
   OR d."userId"<>a.recipient_user OR d."tenantId"<>a.tenant_id OR d."companyId"<>a.company_id
   OR NOT EXISTS(SELECT 1 FROM company_control.manager_appointment old WHERE old.membership_id=cm AND old.recipient_user=a.recipient_user AND old.state='revoked')))
 OR EXISTS(SELECT 1 FROM public."CompanyOperationalGrant" WHERE "membershipId"=cm)
 OR NOT EXISTS(SELECT 1 FROM public."CompanyMembership" WHERE id=cm AND "tenantId"=a.tenant_id AND "tenantMembershipId"=tm AND status='active') THEN RAISE EXCEPTION 'Unmanaged manager target';END IF;
 SELECT array_agg(id) INTO ids FROM public."Permission" WHERE key IN('membership.invite','membership.delegateOperational');IF cardinality(ids) IS DISTINCT FROM 2 THEN RAISE EXCEPTION 'Manager catalog incomplete';END IF;
 SELECT id INTO role_id FROM public."Role" WHERE "companyId"=a.company_id AND code='owner-operational-manager.v1' FOR UPDATE;
 IF role_id IS NULL THEN role_id=gen_random_uuid();INSERT INTO public."Role"(id,code,name,"companyId","updatedAt") VALUES(role_id,'owner-operational-manager.v1','Operational access manager',a.company_id,clock_timestamp());
  INSERT INTO public."RolePermission"(id,"roleId","permissionId") SELECT gen_random_uuid(),role_id,p FROM unnest(ids) p;
 ELSIF EXISTS(SELECT 1 FROM public."Role" WHERE id=role_id AND ("isSystem" OR "isOwnerRole"))
 OR (SELECT array_agg("permissionId" ORDER BY "permissionId") FROM public."RolePermission" WHERE "roleId"=role_id) IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM unnest(ids) x) THEN RAISE EXCEPTION 'Manager role conflict';END IF;
 INSERT INTO public."MembershipRole"(id,"membershipId","roleId") VALUES(gen_random_uuid(),cm,role_id);
 INSERT INTO public."MembershipScope"(id,"membershipId","scopeType","scopeRefId","updatedAt") VALUES(gen_random_uuid(),cm,'company',a.company_id,clock_timestamp());
 INSERT INTO public."CompanyDelegationAuthority"("membershipId","userId","tenantId","companyId","tenantMembershipId","ceilingRevision","warehouseIds") VALUES(cm,a.recipient_user,a.tenant_id,a.company_id,tm,'operational-delegation.v1',a.warehouse_ids)
 ON CONFLICT("membershipId") DO UPDATE SET enabled=true,"ceilingRevision"=EXCLUDED."ceilingRevision","warehouseIds"=EXCLUDED."warehouseIds";
 UPDATE identity_security.user_state SET required_mfa=true,security_version=security_version+1 WHERE user_id=a.recipient_user RETURNING security_version INTO sv;
 UPDATE company_control.manager_appointment SET state='accepted',version=version+1,accepted_at=clock_timestamp(),membership_id=cm,manager_role_id=role_id,manager_security_version=sv WHERE id=a.id;
 INSERT INTO company_control.manager_history(id,appointment_id,kind,target_membership,version) VALUES(gen_random_uuid(),a.id,'manager.accept',cm,a.version+1);
 RETURN cm;
END $$;
CREATE FUNCTION company_control.revoke_manager(appointment uuid,proof_session uuid,operation uuid) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a company_control.manager_appointment%ROWTYPE;m record;n integer=0;
BEGIN
 SELECT * INTO STRICT a FROM company_control.manager_appointment WHERE id=appointment FOR UPDATE;
 IF NOT EXISTS(SELECT 1 FROM company_control.receipt r JOIN identity_security.session s ON s.id=r.session_id
  JOIN company_control.owner o ON o.user_id=r.user_id AND o.company_id=a.company_id JOIN identity_security.user_state u ON u.user_id=o.user_id
  WHERE r.operation_id=operation AND r.session_id=proof_session AND r.kind='manager.revoke' AND r.result->>'appointmentId'=a.id::text
  AND r.user_id=a.owner_user AND s.stage='identity' AND s.mfa_at IS NOT NULL AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND s.version=u.security_version
  AND u.required_mfa AND u.maintenance_state='clear') THEN RAISE EXCEPTION 'Owner revocation proof required';END IF;
 IF a.state NOT IN('pending','accepted') THEN RAISE EXCEPTION 'Manager state conflict';END IF;
 UPDATE company_control.manager_appointment SET state=CASE WHEN state='pending' THEN 'cancelled' ELSE 'revoked' END,version=version+1 WHERE id=a.id;
 IF a.membership_id IS NOT NULL THEN
  FOR m IN SELECT id,"userId" FROM public."CompanyMembership" WHERE id=a.membership_id OR id IN(SELECT membership_id FROM company_control.manager_grant WHERE appointment_id=a.id) ORDER BY "userId",id LOOP
   PERFORM user_id FROM identity_security.user_state WHERE user_id=m."userId" FOR UPDATE;
   PERFORM id FROM public."CompanyMembership" WHERE id=m.id FOR UPDATE;
   IF m.id<>a.membership_id THEN
    DELETE FROM public."MembershipRole" r USING public."CompanyOperationalGrant" g WHERE g."membershipId"=m.id AND r."membershipId"=m.id AND r."roleId"=g."roleId";
    IF NOT EXISTS(SELECT 1 FROM public."MembershipRole" WHERE "membershipId"=m.id) THEN DELETE FROM public."MembershipScope" WHERE "membershipId"=m.id;END IF;
    UPDATE public."CompanyOperationalGrant" SET enabled=false WHERE "membershipId"=m.id;n=n+1;
   ELSE
    UPDATE public."CompanyDelegationAuthority" SET enabled=false WHERE "membershipId"=m.id;
    DELETE FROM public."MembershipRole" r USING public."Role" p WHERE r."membershipId"=m.id AND p.id=r."roleId" AND p.code='owner-operational-manager.v1';
    IF NOT EXISTS(SELECT 1 FROM public."MembershipRole" WHERE "membershipId"=m.id) THEN DELETE FROM public."MembershipScope" WHERE "membershipId"=m.id;END IF;
   END IF;
   UPDATE public."UserRefreshSession" SET "revokedAt"=clock_timestamp() WHERE "companyMembershipId"=m.id AND "revokedAt" IS NULL;
   UPDATE identity_security.session SET revoked_at=clock_timestamp() WHERE user_id=m."userId" AND (selected_membership=m.id OR id IN(SELECT id FROM company_control.session WHERE binding=a.id)) AND revoked_at IS NULL;
   UPDATE public."CompanyMembership" SET "authorizationVersion"="authorizationVersion"+1 WHERE id=m.id;
   INSERT INTO company_control.manager_history(id,appointment_id,kind,target_membership,version) VALUES(gen_random_uuid(),a.id,'dependency.revoked',m.id,a.version+1);
  END LOOP;
  UPDATE public."CompanyInvitation" SET state='cancelled' WHERE "inviterMembershipId"=a.membership_id AND state='pending';
 END IF;RETURN n;
END $$;
REVOKE ALL ON ALL TABLES IN SCHEMA company_control FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA company_control FROM PUBLIC;
GRANT SELECT,INSERT ON company_control.manager_appointment TO cp_control_runtime;
GRANT SELECT(name) ON public."User" TO cp_control_runtime;
GRANT SELECT(id,name,"tenantId") ON public."Warehouse" TO cp_control_runtime;
GRANT SELECT ON company_control.manager_grant,company_control.manager_history TO cp_control_runtime;
GRANT EXECUTE ON FUNCTION company_control.manager_context(uuid),company_control.manager_admits(uuid),company_control.manager_target(uuid,uuid),company_control.lock_manager(uuid),company_control.accept_manager(uuid,uuid),company_control.revoke_manager(uuid,uuid,uuid) TO cp_control_runtime;
-- Business runtime EXECUTEs are granted separately by an explicit named-role proposal.
COMMIT;
