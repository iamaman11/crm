-- Original Sales: append-only forecast decisions. A row is also its exact receipt.
CREATE TABLE crm_sales_forecast_events (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 quota_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0),
 submission_version INTEGER NOT NULL CHECK(submission_version>0 AND submission_version<=version),
 report_id TEXT NOT NULL,
 action TEXT NOT NULL CHECK(action IN ('submit','review','approve','reject','supersede')),
 status TEXT NOT NULL CHECK(status IN ('submitted','in_review','approved','rejected','superseded')),
 state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object'),
 actor TEXT NOT NULL CHECK(length(trim(actor))>0),
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
 PRIMARY KEY(tenant,quota_id,version),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,quota_id) REFERENCES crm_sales_quota_records(tenant,id),
 FOREIGN KEY(tenant,report_id) REFERENCES crm_sales_performance_reports(tenant,id),
 CHECK(json_extract(state,'$.version')=version),
 CHECK(json_extract(state,'$.submission_version')=submission_version),
 CHECK(json_extract(state,'$.source.report_id')=report_id),
 CHECK(json_extract(state,'$.source.quota.quota_id')=quota_id),
 CHECK(json_extract(state,'$.status')=status),
 CHECK(json_extract(state,'$.actor')=actor)
);
CREATE TRIGGER crm_sales_forecast_event_immutable_update
 BEFORE UPDATE ON crm_sales_forecast_events BEGIN
 SELECT RAISE(ABORT,'SALES_FORECAST_EVENT_IMMUTABLE');
END;
CREATE TRIGGER crm_sales_forecast_event_immutable_delete
 BEFORE DELETE ON crm_sales_forecast_events BEGIN
 SELECT RAISE(ABORT,'SALES_FORECAST_EVENT_IMMUTABLE');
END;
CREATE TRIGGER crm_sales_forecast_event_guard
 BEFORE INSERT ON crm_sales_forecast_events BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((
  SELECT MAX(version)+1 FROM crm_sales_forecast_events
  WHERE tenant=NEW.tenant AND quota_id=NEW.quota_id
 ),1) THEN RAISE(ABORT,'SALES_FORECAST_VERSION_CONFLICT') END;
 SELECT CASE WHEN NOT EXISTS (
  SELECT 1 FROM crm_sales_performance_reports r
  WHERE r.tenant=NEW.tenant AND r.id=NEW.report_id AND r.quota_id=NEW.quota_id
    AND json(r.state)=json(json_extract(NEW.state,'$.source'))
 ) THEN RAISE(ABORT,'SALES_FORECAST_SOURCE_INVALID') END;
 SELECT CASE WHEN NEW.action='submit' AND (
   NEW.submission_version<>NEW.version OR NEW.status<>'submitted'
   OR json_extract(NEW.state,'$.submitted_by')<>NEW.actor
   OR (NEW.version>1 AND NOT EXISTS (
    SELECT 1 FROM crm_sales_forecast_events p
    WHERE p.tenant=NEW.tenant AND p.quota_id=NEW.quota_id AND p.version=NEW.version-1
     AND p.status IN ('rejected','superseded')
   ))
 ) THEN RAISE(ABORT,'SALES_FORECAST_TRANSITION_CONFLICT') END;
 SELECT CASE WHEN NEW.action<>'submit' AND NOT EXISTS (
  SELECT 1 FROM crm_sales_forecast_events p
  WHERE p.tenant=NEW.tenant AND p.quota_id=NEW.quota_id AND p.version=NEW.version-1
   AND NEW.submission_version=p.submission_version AND NEW.report_id=p.report_id
   AND json_extract(NEW.state,'$.scenarios')=json_extract(p.state,'$.scenarios')
   AND json_extract(NEW.state,'$.submitted_by')=json_extract(p.state,'$.submitted_by')
   AND json_extract(NEW.state,'$.submitted_at')=json_extract(p.state,'$.submitted_at')
   AND CAST(json_extract(NEW.state,'$.changed_at') AS INTEGER)>=CAST(json_extract(p.state,'$.changed_at') AS INTEGER)
   AND (
    (NEW.action='review' AND p.status='submitted' AND NEW.status='in_review')
    OR (NEW.action='approve' AND p.status='in_review' AND NEW.status='approved'
       AND NEW.actor=json_extract(p.state,'$.reviewer'))
    OR (NEW.action='reject' AND p.status='in_review' AND NEW.status='rejected'
       AND NEW.actor=json_extract(p.state,'$.reviewer'))
    OR (NEW.action='supersede' AND p.status IN ('submitted','in_review','approved') AND NEW.status='superseded')
   )
 ) THEN RAISE(ABORT,'SALES_FORECAST_TRANSITION_CONFLICT') END;
 SELECT CASE WHEN NEW.action IN ('review','approve','reject') AND (
  NEW.actor=json_extract(NEW.state,'$.submitted_by')
  OR NEW.actor<>json_extract(NEW.state,'$.reviewer')
 ) THEN RAISE(ABORT,'SALES_FORECAST_REVIEWER_DENIED') END;
END;
CREATE TRIGGER crm_sales_forecast_event_audit
 AFTER INSERT ON crm_sales_forecast_events BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'sales.forecast.'||NEW.action,NEW.quota_id,datetime('now'),NEW.request_id,NEW.actor);
END;
