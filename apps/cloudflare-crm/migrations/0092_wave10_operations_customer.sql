-- W10C #573: typed shared-phone observation in the original identity owner.
-- No data rewrite, no new candidate aggregate; preserve all existing guards.
CREATE INDEX crm_identity_active_phone_lookup
 ON crm_contact_point_records(tenant,json_extract(state,'$.normalized_value'),party_id,id)
 WHERE json_extract(state,'$.kind')='phone' AND json_extract(state,'$.status')='active';

DROP TRIGGER crm_identity_candidate_create_guard;
CREATE TRIGGER crm_identity_candidate_create_guard BEFORE INSERT ON crm_identity_candidate_cases BEGIN
 SELECT CASE WHEN NEW.version!=1 OR NEW.status!='open' OR NEW.last_action!='register'
   OR json_extract(NEW.state,'$.case_id') IS NOT NEW.id
   OR json_extract(NEW.state,'$.left_party_id') IS NOT NEW.left_party
   OR json_extract(NEW.state,'$.right_party_id') IS NOT NEW.right_party
   OR json_extract(NEW.state,'$.version') IS NOT NEW.version
   OR json_extract(NEW.state,'$.status') IS NOT NEW.status
   OR json_array_length(NEW.state,'$.evidence_history')!=1
   OR COALESCE(json_array_length(NEW.state,'$.superseded_decisions'),0)!=0
 THEN RAISE(ABORT,'IDENTITY_CANDIDATE_CREATE_INVALID') END;
 SELECT CASE WHEN
   NOT EXISTS(SELECT 1 FROM crm_party_records p WHERE p.tenant=NEW.tenant AND p.id=NEW.left_party
     AND p.version=json_extract(NEW.state,'$.evidence_history[#-1].left_party_version'))
   OR NOT EXISTS(SELECT 1 FROM crm_party_records p WHERE p.tenant=NEW.tenant AND p.id=NEW.right_party
     AND p.version=json_extract(NEW.state,'$.evidence_history[#-1].right_party_version'))
   OR NOT EXISTS(SELECT 1 FROM crm_contact_point_records a JOIN crm_contact_point_records b ON b.tenant=a.tenant
     WHERE a.tenant=NEW.tenant AND a.id=NEW.left_contact AND b.id=NEW.right_contact
       AND a.party_id=NEW.left_party AND b.party_id=NEW.right_party
       AND a.version=NEW.left_contact_version AND b.version=NEW.right_contact_version
       AND json_extract(a.state,'$.kind') IN ('email','phone') AND json_extract(b.state,'$.kind')=json_extract(a.state,'$.kind')
       AND json_extract(a.state,'$.status')='active' AND json_extract(b.state,'$.status')='active'
       AND json_extract(a.state,'$.normalized_value')=json_extract(b.state,'$.normalized_value')
       AND (NEW.last_action!='confirm' OR
         (json_extract(a.state,'$.verification.state')='verified' AND json_extract(b.state,'$.verification.state')='verified')))
 THEN RAISE(ABORT,'IDENTITY_CANDIDATE_SOURCE_CHANGED') END;
END;

DROP TRIGGER crm_identity_candidate_update_sources;
CREATE TRIGGER crm_identity_candidate_update_sources BEFORE UPDATE ON crm_identity_candidate_cases
WHEN NEW.last_action IN ('refresh','confirm','reopen') BEGIN
 SELECT CASE WHEN
   NOT EXISTS(SELECT 1 FROM crm_party_records p WHERE p.tenant=NEW.tenant AND p.id=NEW.left_party
     AND p.version=json_extract(NEW.state,'$.evidence_history[#-1].left_party_version'))
   OR NOT EXISTS(SELECT 1 FROM crm_party_records p WHERE p.tenant=NEW.tenant AND p.id=NEW.right_party
     AND p.version=json_extract(NEW.state,'$.evidence_history[#-1].right_party_version'))
   OR NOT EXISTS(SELECT 1 FROM crm_contact_point_records a JOIN crm_contact_point_records b ON b.tenant=a.tenant
     WHERE a.tenant=NEW.tenant AND a.id=NEW.left_contact AND b.id=NEW.right_contact
       AND a.party_id=NEW.left_party AND b.party_id=NEW.right_party
       AND a.version=NEW.left_contact_version AND b.version=NEW.right_contact_version
       AND json_extract(a.state,'$.kind') IN ('email','phone') AND json_extract(b.state,'$.kind')=json_extract(a.state,'$.kind')
       AND json_extract(a.state,'$.status')='active' AND json_extract(b.state,'$.status')='active'
       AND json_extract(a.state,'$.normalized_value')=json_extract(b.state,'$.normalized_value')
       AND (NEW.last_action!='confirm' OR
         (json_extract(a.state,'$.verification.state')='verified' AND json_extract(b.state,'$.verification.state')='verified')))
 THEN RAISE(ABORT,'IDENTITY_CANDIDATE_SOURCE_CHANGED') END;
END;

DROP TRIGGER crm_identity_merge_review_guard;
CREATE TRIGGER crm_identity_merge_review_guard BEFORE INSERT ON crm_identity_merge_records
WHEN json_extract(NEW.state,'$.decision_ref') GLOB 'candidate-review-v1/*'
 OR EXISTS(SELECT 1 FROM crm_identity_candidate_cases c WHERE c.tenant=NEW.tenant
   AND c.left_party=min(NEW.source_party,NEW.survivor_party)
   AND c.right_party=max(NEW.source_party,NEW.survivor_party))
BEGIN
 SELECT CASE WHEN NOT EXISTS (
   SELECT 1 FROM crm_identity_candidate_cases c
   JOIN crm_contact_point_records a ON a.tenant=c.tenant AND a.id=c.left_contact
   JOIN crm_contact_point_records b ON b.tenant=c.tenant AND b.id=c.right_contact
   WHERE c.tenant=NEW.tenant AND c.status='confirmed_duplicate'
    AND c.left_party=min(NEW.source_party,NEW.survivor_party)
    AND c.right_party=max(NEW.source_party,NEW.survivor_party)
    AND json_extract(NEW.state,'$.decision_ref')='candidate-review-v1/'||c.id||'/'||c.version
    AND json_extract(c.state,'$.evidence_history[#-1].left_party_version')=
      CASE WHEN c.left_party=NEW.source_party THEN json_extract(NEW.state,'$.source_party_version')
        ELSE json_extract(NEW.state,'$.survivor_party_version') END
    AND json_extract(c.state,'$.evidence_history[#-1].right_party_version')=
      CASE WHEN c.right_party=NEW.source_party THEN json_extract(NEW.state,'$.source_party_version')
        ELSE json_extract(NEW.state,'$.survivor_party_version') END
    AND a.party_id=c.left_party AND b.party_id=c.right_party
    AND a.version=c.left_contact_version AND b.version=c.right_contact_version
    AND json_extract(a.state,'$.kind') IN ('email','phone') AND json_extract(b.state,'$.kind')=json_extract(a.state,'$.kind')
    AND json_extract(a.state,'$.status')='active' AND json_extract(b.state,'$.status')='active'
    AND json_extract(a.state,'$.verification.state')='verified'
    AND json_extract(b.state,'$.verification.state')='verified'
    AND json_extract(a.state,'$.normalized_value')=json_extract(b.state,'$.normalized_value')
    AND COALESCE(json_extract(a.state,'$.valid_from_unix_nanos'),0)<=
      CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000
    AND COALESCE(json_extract(b.state,'$.valid_from_unix_nanos'),0)<=
      CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000
    AND COALESCE(json_extract(a.state,'$.valid_until_unix_nanos'),9223372036854775807)>
      CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000
    AND COALESCE(json_extract(b.state,'$.valid_until_unix_nanos'),9223372036854775807)>
      CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000
 ) THEN RAISE(ABORT,'IDENTITY_MERGE_REVIEW_STALE_OR_REQUIRED') END;
END;

