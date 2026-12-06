-- #557: documented manual feedback, not a verified external survey channel.
-- Existing immutable surveys/responses/receipts and Knowledge feedback are unchanged.
CREATE TABLE crm_support_feedback_evidence_versions (
 tenant TEXT NOT NULL, case_id TEXT NOT NULL, survey_id TEXT NOT NULL,
 reference TEXT NOT NULL CHECK(reference=trim(reference) AND length(reference) BETWEEN 1 AND 200),
 version INTEGER NOT NULL CHECK(version>0),
 case_version INTEGER NOT NULL, survey_version INTEGER NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('csat','nps','ces')),
 source TEXT NOT NULL CHECK(source IN ('contact_note','document_reference','staff_attestation')),
 outcome TEXT NOT NULL CHECK(outcome IN ('answer','no_response')),
 score INTEGER, evidence TEXT NOT NULL CHECK(length(trim(evidence)) BETWEEN 1 AND 4000),
 correction TEXT NOT NULL CHECK((version=1 AND correction='') OR (version>1 AND length(trim(correction)) BETWEEN 1 AND 4000)),
 actor TEXT NOT NULL, occurred_at INTEGER NOT NULL, idem_key TEXT NOT NULL,
 idem_digest TEXT NOT NULL, request_id TEXT NOT NULL,
 PRIMARY KEY(tenant,case_id,survey_id,reference,version),
 FOREIGN KEY(tenant,case_id,case_version) REFERENCES crm_support_case_events(tenant,case_id,version),
 FOREIGN KEY(tenant,survey_id,survey_version) REFERENCES crm_support_survey_versions(tenant,survey_id,version),
 CHECK((outcome='no_response' AND score IS NULL) OR
       (outcome='answer' AND score IS NOT NULL AND typeof(score)='integer' AND
        ((kind='csat' AND score BETWEEN 1 AND 5) OR (kind='nps' AND score BETWEEN 0 AND 10) OR (kind='ces' AND score BETWEEN 1 AND 7))))
);
CREATE VIEW crm_support_feedback_evidence_current AS
 SELECT e.* FROM crm_support_feedback_evidence_versions e WHERE NOT EXISTS (
 SELECT 1 FROM crm_support_feedback_evidence_versions n
 WHERE n.tenant=e.tenant AND n.case_id=e.case_id AND n.survey_id=e.survey_id AND n.reference=e.reference AND n.version>e.version);
CREATE TRIGGER crm_support_feedback_evidence_guard BEFORE INSERT ON crm_support_feedback_evidence_versions BEGIN
 SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM crm_users WHERE tenant_id=NEW.tenant AND email=NEW.actor AND active=1 AND role='admin')
 OR NOT EXISTS (SELECT 1 FROM crm_support_cases WHERE tenant=NEW.tenant AND id=NEW.case_id AND version=NEW.case_version AND status='resolved')
 OR EXISTS (SELECT 1 FROM crm_support_receipts WHERE tenant=NEW.tenant AND key=NEW.idem_key)
 OR EXISTS (SELECT 1 FROM crm_support_sla_receipts WHERE tenant=NEW.tenant AND key=NEW.idem_key)
 OR EXISTS (SELECT 1 FROM crm_support_depth_receipts WHERE tenant=NEW.tenant AND key=NEW.idem_key)
 OR length(trim(NEW.request_id))=0
 OR EXISTS (SELECT 1 FROM crm_support_feedback_responses WHERE tenant=NEW.tenant AND case_id=NEW.case_id AND survey_id=NEW.survey_id AND respondent_key=NEW.reference)
 OR NEW.version<>COALESCE((SELECT version+1 FROM crm_support_feedback_evidence_current WHERE tenant=NEW.tenant AND case_id=NEW.case_id AND survey_id=NEW.survey_id AND reference=NEW.reference),1)
 OR (NEW.version=1 AND NOT EXISTS (SELECT 1 FROM crm_support_survey_current WHERE tenant=NEW.tenant AND survey_id=NEW.survey_id AND version=NEW.survey_version AND kind=NEW.kind AND active=1))
 OR (NEW.version>1 AND NOT EXISTS (SELECT 1 FROM crm_support_feedback_evidence_current WHERE tenant=NEW.tenant AND case_id=NEW.case_id AND survey_id=NEW.survey_id AND reference=NEW.reference AND survey_version=NEW.survey_version AND kind=NEW.kind AND case_version<=NEW.case_version AND occurred_at<=NEW.occurred_at))
 THEN RAISE(ABORT,'SUPPORT_FEEDBACK_EVIDENCE_CONFLICT') END;
END;
CREATE TRIGGER crm_support_feedback_legacy_reference_guard BEFORE INSERT ON crm_support_feedback_responses BEGIN
 SELECT CASE WHEN EXISTS (SELECT 1 FROM crm_support_feedback_evidence_versions WHERE tenant=NEW.tenant AND case_id=NEW.case_id AND survey_id=NEW.survey_id AND reference=NEW.respondent_key)
 THEN RAISE(ABORT,'SUPPORT_FEEDBACK_EVIDENCE_CONFLICT') END;
END;
CREATE TRIGGER crm_support_feedback_evidence_receipt AFTER INSERT ON crm_support_feedback_evidence_versions BEGIN
 INSERT INTO crm_support_depth_receipts VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'feedback_evidence',NEW.case_id,NEW.version,
 json_object('case_id',NEW.case_id,'survey_id',NEW.survey_id,'reference',NEW.reference,'version',NEW.version,'case_version',NEW.case_version,'survey_version',NEW.survey_version,'kind',NEW.kind,'source',NEW.source,'outcome',NEW.outcome,'score',NEW.score,'evidence',NEW.evidence,'correction',NEW.correction,'actor',NEW.actor,'occurred_at',NEW.occurred_at,'request_id',NEW.request_id),NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'support.depth.feedback_evidence',NEW.case_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_support_feedback_evidence_no_update BEFORE UPDATE ON crm_support_feedback_evidence_versions BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_feedback_evidence_no_delete BEFORE DELETE ON crm_support_feedback_evidence_versions BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
