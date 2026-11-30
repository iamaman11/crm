"""SQLite compatibility test for 0047 -> 0051 using minimal predecessor authorities.

This is not a full workerd/D1 or all-migrations acceptance test.
"""
import json
import os
from pathlib import Path
import sqlite3
import unittest

MIGRATIONS = Path(os.environ.get("CRM_SLA_MIGRATIONS", Path(__file__).resolve().parents[3] / "apps/cloudflare-crm/migrations"))
CALC = "business-seconds-v1/jiff-0.2.46/tzdb-0.1.10"
PREDECESSORS = """
PRAGMA foreign_keys=ON;
CREATE TABLE crm_tenants(id TEXT PRIMARY KEY);
CREATE TABLE crm_users(email TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, active INTEGER, role TEXT);
CREATE TABLE crm_access_teams(tenant TEXT, id TEXT, state TEXT, PRIMARY KEY(tenant,id));
CREATE TABLE crm_party_records(tenant TEXT, id TEXT, PRIMARY KEY(tenant,id));
CREATE TABLE crm_account_records(tenant TEXT, id TEXT, state TEXT, PRIMARY KEY(tenant,id));
CREATE TABLE crm_audit(id TEXT PRIMARY KEY,tenant_id TEXT,action TEXT,subject_id TEXT,created_at TEXT,request_id TEXT,actor TEXT);
INSERT INTO crm_tenants VALUES('t'),('foreign');
INSERT INTO crm_users VALUES('admin@example.test','t',1,'admin'),('viewer@example.test','t',1,'viewer'),('foreign@example.test','foreign',1,'admin');
INSERT INTO crm_access_teams VALUES('t','team','{"active":true,"member_emails":["admin@example.test"]}');
INSERT INTO crm_party_records VALUES('t','party');
"""
OLD_TABLES = ("crm_support_queues", "crm_support_cases", "crm_support_case_events", "crm_support_receipts", "crm_audit")


def setup(populated=False):
    db = sqlite3.connect(":memory:")
    db.executescript(PREDECESSORS)
    db.executescript((MIGRATIONS / "0047_service_cases.sql").read_text())
    if populated:
        db.execute("INSERT INTO crm_support_queues VALUES(?,?,?,?,?,?,?,?,?,?)",
                   ('t','queue','Queue',1,'team',1,'old-q','digest-q','request-q','admin@example.test'))
        db.execute("""INSERT INTO crm_support_cases(tenant,id,party_id,subject,description,priority,status,queue_id,team_id,version,created_at,updated_at,event_kind,idem_key,idem_digest,request_id,actor)
                      VALUES('t','case','party','Subject','','normal','open','queue','team',1,100,100,'create','old-case','digest-case','request-case','admin@example.test')""")
        db.commit()
    return db


def migrate(db):
    db.executescript((MIGRATIONS / "0051_support_sla_calendar.sql").read_text())


def old_rows(db):
    return {table: db.execute(f"SELECT * FROM {table} ORDER BY rowid").fetchall() for table in OLD_TABLES}


def calendar(db, version=1, key='calendar-1', active=1, actor='admin@example.test'):
    db.execute("INSERT INTO crm_support_calendar_versions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
               ('t','cal',version,active,'Europe/Warsaw',CALC,json.dumps([[{'start_minute':540,'end_minute':1020}]]*5+[[],[]]),'{}',actor,100+version,key,'digest-'+key,'request-'+key))


def policy(db, version=1, cal_version=1, key='policy-1', active=1, actor='admin@example.test'):
    db.execute("INSERT INTO crm_support_sla_policy_versions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
               ('t','policy',version,active,'queue','normal','cal',cal_version,3600,7200,actor,100+version,key,'digest-'+key,'request-'+key))


def event(db, version=1, case_version=1, kind='attach', key='attach-1', reason='reason', actor='admin@example.test', request=None, policy_version=1, cal_version=1):
    digest = 'digest-'+key if key is not None else None
    request = request or ('request-'+key if key is not None else 'request-case')
    snapshot = json.dumps({'case_id':'case','version':version,'case_version':case_version})
    db.execute("INSERT INTO crm_support_case_sla_events VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
               ('t','case',version,case_version,'policy',policy_version,'cal',cal_version,CALC,kind,reason,actor,200+version,snapshot,400,500,3600,7200,'running','running',key,digest,request))


class SlaMigrationTest(unittest.TestCase):
    def test_clean_install(self):
        db = setup()
        migrate(db)
        self.assertEqual(db.execute('PRAGMA foreign_key_check').fetchall(), [])
        for table in ('crm_support_calendar_versions','crm_support_sla_policy_versions','crm_support_case_sla_events','crm_support_sla_receipts'):
            self.assertEqual(db.execute(f'SELECT count(*) FROM {table}').fetchone(), (0,))

    def test_populated_upgrade_is_additive(self):
        db = setup(True)
        before = old_rows(db)
        migrate(db)
        self.assertEqual(before, old_rows(db))
        self.assertEqual(db.execute('PRAGMA foreign_key_check').fetchall(), [])

    def test_versions_viewer_receipts_and_immutability(self):
        db = setup(True)
        migrate(db)
        with self.assertRaises(sqlite3.IntegrityError):
            calendar(db, actor='viewer@example.test')
        with self.assertRaises(sqlite3.IntegrityError):
            calendar(db, version=2)
        calendar(db)
        policy(db)
        with self.assertRaises(sqlite3.IntegrityError):
            event(db, actor='viewer@example.test')
        with self.assertRaises(sqlite3.IntegrityError):
            event(db, case_version=2)
        event(db)
        with self.assertRaises(sqlite3.IntegrityError):
            event(db, version=2, kind='pause', key='attach-1')
        event(db, version=2, kind='pause', key='pause-1')
        calendar(db, version=2, key='calendar-2', active=0)
        with self.assertRaises(sqlite3.IntegrityError):
            policy(db, version=2, key='policy-2', cal_version=2)
        event(db, version=3, kind='resume', key='resume-1')
        self.assertEqual(db.execute('SELECT version FROM crm_support_case_sla_current').fetchone(), (3,))
        self.assertEqual(db.execute('SELECT version,active FROM crm_support_calendars_current').fetchone(), (2,0))
        self.assertEqual(json.loads(db.execute("SELECT state FROM crm_support_sla_receipts WHERE key='calendar-1'").fetchone()[0])['active'], True)
        self.assertEqual(db.execute('SELECT count(*) FROM crm_support_sla_receipts').fetchone(), (6,))
        self.assertEqual(db.execute("SELECT count(*) FROM crm_audit WHERE action LIKE 'support.sla.%' OR action='support.calendar.save'").fetchone(), (6,))
        for table in ('crm_support_calendar_versions','crm_support_sla_policy_versions','crm_support_case_sla_events','crm_support_sla_receipts'):
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(f'UPDATE {table} SET tenant=tenant')
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute(f'DELETE FROM {table}')
        self.assertEqual(db.execute('PRAGMA foreign_key_check').fetchall(), [])

    def test_escalation_is_atomic_and_links_original_case_receipt(self):
        db = setup(True)
        migrate(db)
        calendar(db)
        policy(db)
        event(db)
        db.commit()
        # An assignee-only escalation keeps the pinned policy revision.
        sql = """UPDATE crm_support_cases SET assignee='admin@example.test',version=2,updated_at=210,event_kind='assign',idem_key='esc',idem_digest='digest-esc',request_id='request-esc' WHERE tenant='t' AND id='case' AND version=1"""
        with self.assertRaises(sqlite3.IntegrityError):
            with db:
                db.execute(sql)
                event(db, version=3, case_version=2, kind='escalate', key='esc')
        self.assertEqual(db.execute("SELECT version FROM crm_support_cases WHERE id='case'").fetchone(), (1,))
        with db:
            db.execute(sql)
            event(db, version=2, case_version=2, kind='escalate', key='esc')
        self.assertEqual(db.execute("SELECT version FROM crm_support_cases WHERE id='case'").fetchone(), (2,))
        for table in ('crm_support_receipts','crm_support_sla_receipts'):
            self.assertEqual(db.execute(f"SELECT digest,original_request_id FROM {table} WHERE key='esc'").fetchone(), ('digest-esc','request-esc'))
        self.assertEqual(db.execute("SELECT count(*) FROM crm_audit WHERE request_id='request-esc'").fetchone(), (2,))
        self.assertEqual(db.execute('PRAGMA foreign_key_check').fetchall(), [])


if __name__ == '__main__':
    unittest.main(verbosity=2)
