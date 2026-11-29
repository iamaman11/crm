-- #515: support-owned records; shared authorities remain in their owners.
CREATE TABLE crm_support_queues (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL,
 name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 200),
 active INTEGER NOT NULL CHECK(active IN (0,1)),
 team_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0),
 idem_key TEXT NOT NULL CHECK(length(trim(idem_key))>0),
 idem_digest TEXT NOT NULL CHECK(length(trim(idem_digest))>0),
 request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
 actor TEXT NOT NULL CHECK(length(trim(actor))>0),
 PRIMARY KEY(tenant,id),
 FOREIGN KEY(tenant,team_id) REFERENCES crm_access_teams(tenant,id)
);
CREATE TABLE crm_support_cases (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL,
 party_id TEXT, account_id TEXT,
 subject TEXT NOT NULL CHECK(length(trim(subject)) BETWEEN 1 AND 240),
 description TEXT NOT NULL CHECK(length(description)<=16000),
 priority TEXT NOT NULL CHECK(priority IN ('low','normal','high','urgent')),
 status TEXT NOT NULL CHECK(status IN ('open','in_progress','resolved')),
 queue_id TEXT NOT NULL, team_id TEXT NOT NULL, assignee TEXT,
 version INTEGER NOT NULL CHECK(version>0),
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL CHECK(updated_at>=created_at),
 event_kind TEXT NOT NULL CHECK(event_kind IN ('create','assign','priority','start','resolve','reopen','note')),
 reason TEXT NOT NULL DEFAULT '',
 note_text TEXT NOT NULL DEFAULT '',
 idem_key TEXT NOT NULL CHECK(length(trim(idem_key))>0),
 idem_digest TEXT NOT NULL CHECK(length(trim(idem_digest))>0),
 request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
 actor TEXT NOT NULL CHECK(length(trim(actor))>0),
 PRIMARY KEY(tenant,id),
 CHECK(party_id IS NOT NULL OR account_id IS NOT NULL),
 FOREIGN KEY(tenant,party_id) REFERENCES crm_party_records(tenant,id),
 FOREIGN KEY(tenant,account_id) REFERENCES crm_account_records(tenant,id),
 FOREIGN KEY(tenant,queue_id) REFERENCES crm_support_queues(tenant,id),
 FOREIGN KEY(tenant,team_id) REFERENCES crm_access_teams(tenant,id),
 FOREIGN KEY(assignee) REFERENCES crm_users(email)
);
CREATE INDEX crm_support_case_queue ON crm_support_cases(tenant,queue_id,id);
CREATE INDEX crm_support_case_status ON crm_support_cases(tenant,status,priority,id);
CREATE INDEX crm_support_case_assignment ON crm_support_cases(tenant,team_id,assignee,id);
CREATE INDEX crm_support_case_party ON crm_support_cases(tenant,party_id,id);
CREATE INDEX crm_support_case_account ON crm_support_cases(tenant,account_id,id);
CREATE TABLE crm_support_receipts (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 key TEXT NOT NULL, digest TEXT NOT NULL,
 resource_kind TEXT NOT NULL CHECK(resource_kind IN ('case','queue')),
 resource_id TEXT NOT NULL, version INTEGER NOT NULL CHECK(version>0),
 state TEXT NOT NULL CHECK(json_valid(state)), original_request_id TEXT NOT NULL,
 PRIMARY KEY(tenant,key),
 UNIQUE(tenant,resource_kind,resource_id,version)
);
CREATE TABLE crm_support_case_events (
 tenant TEXT NOT NULL, case_id TEXT NOT NULL, version INTEGER NOT NULL,
 kind TEXT NOT NULL, from_status TEXT, to_status TEXT NOT NULL,
 reason TEXT NOT NULL, note_text TEXT NOT NULL,
 visibility TEXT CHECK(visibility IS NULL OR visibility='internal'),
 actor TEXT NOT NULL, occurred_at INTEGER NOT NULL, request_id TEXT NOT NULL,
 PRIMARY KEY(tenant,case_id,version),
 FOREIGN KEY(tenant,case_id) REFERENCES crm_support_cases(tenant,id),
 CHECK((kind='note' AND visibility='internal' AND length(trim(note_text))>0) OR
       (kind<>'note' AND visibility IS NULL AND note_text=''))
);
CREATE TRIGGER crm_support_queue_insert_guard BEFORE INSERT ON crm_support_queues BEGIN
 SELECT CASE WHEN NEW.version<>1 OR NOT EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin') OR NOT EXISTS (SELECT 1 FROM crm_access_teams t WHERE t.tenant=NEW.tenant AND t.id=NEW.team_id AND json_extract(t.state,'$.active')=1) THEN RAISE(ABORT,'SUPPORT_QUEUE_INVALID') END;
END;
CREATE TRIGGER crm_support_queue_update_guard BEFORE UPDATE ON crm_support_queues BEGIN
 SELECT CASE WHEN NEW.tenant<>OLD.tenant OR NEW.id<>OLD.id OR NEW.version<>OLD.version+1 OR NOT EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin') OR NOT EXISTS (SELECT 1 FROM crm_access_teams t WHERE t.tenant=NEW.tenant AND t.id=NEW.team_id AND json_extract(t.state,'$.active')=1) THEN RAISE(ABORT,'SUPPORT_QUEUE_INVALID') END;
END;
CREATE TRIGGER crm_support_case_insert_guard BEFORE INSERT ON crm_support_cases BEGIN
 SELECT CASE WHEN NEW.version<>1 OR NEW.status<>'open' OR NEW.event_kind<>'create' OR NEW.reason<>'' OR NEW.note_text<>'' OR NEW.created_at<>NEW.updated_at OR NOT EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin') OR NOT (NEW.account_id IS NULL OR EXISTS (SELECT 1 FROM crm_account_records a WHERE a.tenant=NEW.tenant AND a.id=NEW.account_id AND json_extract(a.state,'$.status')='active' AND (NEW.party_id IS NULL OR EXISTS (SELECT 1 FROM json_each(a.state,'$.party_associations') p WHERE json_extract(p.value,'$.party_id')=NEW.party_id)))) OR NOT EXISTS (SELECT 1 FROM crm_support_queues q JOIN crm_access_teams t ON t.tenant=q.tenant AND t.id=q.team_id WHERE q.tenant=NEW.tenant AND q.id=NEW.queue_id AND q.active=1 AND q.team_id=NEW.team_id AND json_extract(t.state,'$.active')=1 AND (NEW.assignee IS NULL OR EXISTS (SELECT 1 FROM json_each(t.state,'$.member_emails') r JOIN crm_users u ON u.email=r.value AND u.tenant_id=t.tenant WHERE u.email=NEW.assignee AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%'))) THEN RAISE(ABORT,'SUPPORT_CASE_CREATE_INVALID') END;
END;
CREATE TRIGGER crm_support_case_update_guard BEFORE UPDATE ON crm_support_cases BEGIN
 SELECT CASE WHEN NEW.tenant<>OLD.tenant OR NEW.id<>OLD.id OR NEW.party_id IS NOT OLD.party_id OR NEW.account_id IS NOT OLD.account_id OR NEW.subject<>OLD.subject OR NEW.description<>OLD.description OR NEW.created_at<>OLD.created_at OR NEW.updated_at<OLD.updated_at OR NEW.version<>OLD.version+1 OR NOT EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
 OR NOT ((NEW.event_kind='start' AND OLD.status='open' AND NEW.status='in_progress' AND NEW.reason='')
 OR (NEW.event_kind='resolve' AND OLD.status IN ('open','in_progress') AND NEW.status='resolved' AND length(trim(NEW.reason))>0)
 OR (NEW.event_kind='reopen' AND OLD.status='resolved' AND NEW.status='open' AND length(trim(NEW.reason))>0)
 OR (NEW.event_kind IN ('assign','priority','note') AND NEW.status=OLD.status AND NEW.reason=''))
 OR (NEW.event_kind<>'assign' AND (NEW.queue_id<>OLD.queue_id OR NEW.team_id<>OLD.team_id OR NEW.assignee IS NOT OLD.assignee))
 OR (NEW.event_kind<>'priority' AND NEW.priority<>OLD.priority)
 OR (NEW.event_kind='priority' AND NEW.priority=OLD.priority)
 OR (NEW.event_kind='note' AND length(trim(NEW.note_text))=0)
 OR (NEW.event_kind<>'note' AND NEW.note_text<>'')
 OR (NEW.event_kind='assign' AND NOT EXISTS (SELECT 1 FROM crm_support_queues q JOIN crm_access_teams t ON t.tenant=q.tenant AND t.id=q.team_id WHERE q.tenant=NEW.tenant AND q.id=NEW.queue_id AND q.active=1 AND q.team_id=NEW.team_id AND json_extract(t.state,'$.active')=1 AND (NEW.assignee IS NULL OR EXISTS (SELECT 1 FROM json_each(t.state,'$.member_emails') r JOIN crm_users u ON u.email=r.value AND u.tenant_id=t.tenant WHERE u.email=NEW.assignee AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')))) THEN RAISE(ABORT,'SUPPORT_CASE_UPDATE_INVALID') END;
END;
CREATE TRIGGER crm_support_queue_insert_receipt AFTER INSERT ON crm_support_queues BEGIN
 INSERT INTO crm_support_receipts(tenant,key,digest,resource_kind,resource_id,version,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'queue',NEW.id,NEW.version,json_object('id',NEW.id,'name',NEW.name,'active',NEW.active,'team_id',NEW.team_id,'version',NEW.version),NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'support.queue.create',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_support_queue_update_receipt AFTER UPDATE ON crm_support_queues BEGIN
 INSERT INTO crm_support_receipts(tenant,key,digest,resource_kind,resource_id,version,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'queue',NEW.id,NEW.version,json_object('id',NEW.id,'name',NEW.name,'active',NEW.active,'team_id',NEW.team_id,'version',NEW.version),NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'support.queue.update',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_support_case_insert_receipt AFTER INSERT ON crm_support_cases BEGIN
 INSERT INTO crm_support_receipts(tenant,key,digest,resource_kind,resource_id,version,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'case',NEW.id,NEW.version,json_object('id',NEW.id,'party_id',NEW.party_id,'account_id',NEW.account_id,'subject',NEW.subject,'description',NEW.description,'priority',NEW.priority,'status',NEW.status,'queue_id',NEW.queue_id,'team_id',NEW.team_id,'assignee',NEW.assignee,'version',NEW.version,'created_at',NEW.created_at,'updated_at',NEW.updated_at),NEW.request_id);
 INSERT INTO crm_support_case_events(tenant,case_id,version,kind,from_status,to_status,reason,note_text,visibility,actor,occurred_at,request_id)
 VALUES(NEW.tenant,NEW.id,NEW.version,NEW.event_kind,NULL,NEW.status,NEW.reason,NEW.note_text,CASE WHEN NEW.event_kind='note' THEN 'internal' ELSE NULL END,NEW.actor,NEW.updated_at,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'support.case.'||NEW.event_kind,NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_support_case_update_receipt AFTER UPDATE ON crm_support_cases BEGIN
 INSERT INTO crm_support_receipts(tenant,key,digest,resource_kind,resource_id,version,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'case',NEW.id,NEW.version,json_object('id',NEW.id,'party_id',NEW.party_id,'account_id',NEW.account_id,'subject',NEW.subject,'description',NEW.description,'priority',NEW.priority,'status',NEW.status,'queue_id',NEW.queue_id,'team_id',NEW.team_id,'assignee',NEW.assignee,'version',NEW.version,'created_at',NEW.created_at,'updated_at',NEW.updated_at),NEW.request_id);
 INSERT INTO crm_support_case_events(tenant,case_id,version,kind,from_status,to_status,reason,note_text,visibility,actor,occurred_at,request_id)
 VALUES(NEW.tenant,NEW.id,NEW.version,NEW.event_kind,OLD.status,NEW.status,NEW.reason,NEW.note_text,CASE WHEN NEW.event_kind='note' THEN 'internal' ELSE NULL END,NEW.actor,NEW.updated_at,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'support.case.'||NEW.event_kind,NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_support_case_events_immutable_update BEFORE UPDATE ON crm_support_case_events BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_case_events_immutable_delete BEFORE DELETE ON crm_support_case_events BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_receipts_immutable_update BEFORE UPDATE ON crm_support_receipts BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_receipts_immutable_delete BEFORE DELETE ON crm_support_receipts BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
