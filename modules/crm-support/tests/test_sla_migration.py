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

    def test_contractual_scope_preserves_populated_sla_history(self):
        db = setup(True)
        migrate(db)
        calendar(db)
        policy(db)
        event(db)
        db.commit()
        tracked = ("crm_support_calendar_versions", "crm_support_sla_policy_versions",
                   "crm_support_case_sla_events", "crm_support_sla_receipts", "crm_audit")
        before = {table: db.execute(f"SELECT * FROM {table} ORDER BY rowid").fetchall()
                  for table in tracked}
        db.executescript((MIGRATIONS / "0071_contractual_sla_policy_scope.sql").read_text())
        for table in tracked:
            after = db.execute(f"SELECT * FROM {table} ORDER BY rowid").fetchall()
            if table == "crm_support_sla_policy_versions":
                self.assertEqual(after, [row + (0,) for row in before[table]])
            else:
                self.assertEqual(after, before[table])

        def add_policy(identifier, version=1, contractual=1, actor="admin@example.test"):
            key = f"{identifier}-{version}"
            db.execute("""INSERT INTO crm_support_sla_policy_versions
                (tenant,id,version,active,queue_id,priority,calendar_id,calendar_version,
                 first_response_seconds,resolution_seconds,actor,occurred_at,idem_key,
                 idem_digest,request_id,contractual_only) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                       ('t', identifier, version, 1, 'queue', 'normal', 'cal', 1,
                        900, 3600, actor, 101+version, key, 'digest-'+key,
                        'request-'+key, contractual))

        add_policy("premium")
        add_policy("standard-service")
        with self.assertRaises(sqlite3.IntegrityError):
            add_policy("duplicate-default", contractual=0)
        with self.assertRaises(sqlite3.IntegrityError):
            add_policy("premium", version=2, contractual=0)
        with self.assertRaises(sqlite3.IntegrityError):
            add_policy("viewer-policy", actor="viewer@example.test")
        add_policy("premium", version=2)
        add_policy("policy", version=2, contractual=0)
        self.assertEqual(db.execute("""SELECT id FROM crm_support_sla_policies_current
            WHERE tenant='t' AND queue_id='queue' AND priority='normal'
              AND active=1 AND contractual_only=0""").fetchall(), [('policy',)])
        self.assertEqual(db.execute("""SELECT id,version FROM crm_support_sla_policies_current
            WHERE contractual_only=1 ORDER BY id""").fetchall(),
                         [('premium', 2), ('standard-service', 1)])
        old_receipt = db.execute("""SELECT state FROM crm_support_sla_receipts
            WHERE key='policy-1'""").fetchone()[0]
        self.assertNotIn("contractual_only", json.loads(old_receipt))
        self.assertNotIn("contractual_only", json.loads(db.execute(
            "SELECT state FROM crm_support_sla_receipts WHERE key='policy-2'").fetchone()[0]))
        self.assertIs(json.loads(db.execute(
            "SELECT state FROM crm_support_sla_receipts WHERE key='premium-1'").fetchone()[0]
        )["contractual_only"], True)
        # Until a validated commercial binding exists, direct attachment of a
        # contractual template to the ordinary Case path is forbidden.
        before_events = db.execute("SELECT COUNT(*) FROM crm_support_case_sla_events").fetchone()
        with self.assertRaises(sqlite3.IntegrityError):
            db.execute("""INSERT INTO crm_support_case_sla_events
                SELECT tenant,case_id,2,case_version,'premium',2,calendar_id,
                    calendar_version,calculation_version,'attach','invalid direct attach',
                    actor,occurred_at+1,snapshot,first_response_due,resolution_due,
                    first_response_remaining,resolution_remaining,first_response_state,
                    resolution_state,'illegal-attach','digest-illegal','request-illegal'
                FROM crm_support_case_sla_current WHERE tenant='t' AND case_id='case'""")
        self.assertEqual(db.execute("SELECT COUNT(*) FROM crm_support_case_sla_events").fetchone(),
                         before_events)
        event(db, version=2, kind='pause', key='pause-after-upgrade')
        self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_commercial_case_scope_fences_and_atomic_policy_binding(self):
        db = setup(True)
        migrate(db)
        calendar(db)
        policy(db)
        event(db)
        db.commit()
        old_receipts = db.execute("SELECT * FROM crm_support_receipts ORDER BY key").fetchall()
        old_sla = db.execute("SELECT * FROM crm_support_case_sla_events").fetchall()
        db.executescript((MIGRATIONS / "0059_contracts_lifecycle.sql").read_text())
        db.executescript((MIGRATIONS / "0071_contractual_sla_policy_scope.sql").read_text())
        db.executescript((MIGRATIONS / "0072_case_commercial_scope.sql").read_text())
        self.assertEqual(db.execute("SELECT * FROM crm_support_receipts ORDER BY key").fetchall(), old_receipts)
        self.assertEqual(db.execute("SELECT * FROM crm_support_case_sla_events").fetchall(), old_sla)
        self.assertIsNone(db.execute("SELECT commercial_scope FROM crm_support_cases WHERE id='case'").fetchone()[0])
        db.execute("INSERT INTO crm_account_records VALUES('t','account',?)", ('{"status":"active"}',))
        nanos = 1_000_000_000
        price = {"catalog_item_id":"service","catalog_item_version_id":"service-v1",
                 "price_book_version_id":"book-v1"}
        source = {"order_id":"order","version":1,"account_id":"account","status":"confirmed",
                  "quote":{"status":"accepted","quote":{"quote_id":"quote","revision":1,
                           "calculation":{"lines":[{"price":price}]}}}}
        snapshot = {"contract_id":"contract","version":1,"source":source,
                    "revisions":[{"version":1,"terms":{"effective_from":100*nanos,
                                                      "expires_at":300*nanos}}],
                    "execution":None,"termination":None}
        def append_contract(value, action, at):
            version = value["version"]
            db.execute("INSERT INTO crm_contract_events VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                       ('t','contract',version,'order',1,'account','quote',1,action,
                        'admin@example.test',f'contract-request-{version}',at,json.dumps(value),
                        f'contract-key-{version}','a'*64))
        append_contract(snapshot, "create", 99*nanos)
        executed = {**snapshot,"version":2,"execution":{"recorded_at":100*nanos}}
        append_contract(executed, "execute", 100*nanos)
        for identifier in ("premium","unrelated"):
            db.execute("""INSERT INTO crm_support_sla_policy_versions
                (tenant,id,version,active,queue_id,priority,calendar_id,calendar_version,
                first_response_seconds,resolution_seconds,actor,occurred_at,idem_key,
                idem_digest,request_id,contractual_only) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                       ('t',identifier,1,1,'queue','normal','cal',1,900,3600,
                        'admin@example.test',120,identifier+'-key',identifier+'-digest',
                        identifier+'-request',1))
        scope = {"contract_id":"contract","contract_version":2,"contract_revision":1,
                 "contract_state":"active","account_id":"account",
                 "as_of":150*nanos+123456789,"line":{"line_index":0,**price},
                 "sla":{"normal":{"policy_id":"premium","version":1}}}

        def insert_case(identifier, binding, account="account", at=150):
            db.execute("""INSERT INTO crm_support_cases
              (tenant,id,account_id,subject,description,priority,status,queue_id,team_id,
               version,created_at,updated_at,event_kind,idem_key,idem_digest,request_id,
               actor,commercial_scope)
              VALUES('t',?,?,?,'','normal','open','queue','team',1,?,?,'create',?,?,?,
                     'admin@example.test',?)""",
                       (identifier,account,identifier,at,at,identifier+'-key',
                        identifier+'-digest',identifier+'-request',
                        None if binding is None else json.dumps(binding)))
        def bind_sla(identifier, policy_id):
            db.execute("INSERT INTO crm_support_case_sla_events VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                       ('t',identifier,1,1,policy_id,1,'cal',1,CALC,'create','',
                        'admin@example.test',150,'{}',400,500,900,3600,'running',
                        'running',None,None,identifier+'-request'))
        db.commit()
        for bad in ({**scope,"contract_version":1},{**scope,"contract_revision":2},
                    {**scope,"account_id":"other"},{**scope,"contract_state":"expired"},
                    {**scope,"line":{**scope["line"],"line_index":1}}):
            with self.assertRaises(sqlite3.IntegrityError):
                insert_case("invalid",bad)
        with self.assertRaises(sqlite3.IntegrityError):
            with db:
                insert_case("rolled-back",scope)
                bind_sla("rolled-back","unrelated")
        self.assertEqual(db.execute("SELECT count(*) FROM crm_support_cases WHERE id='rolled-back'").fetchone(),(0,))
        self.assertEqual(db.execute("SELECT count(*) FROM crm_support_receipts WHERE key='rolled-back-key'").fetchone(),(0,))
        with db:
            insert_case("bound",scope)
            bind_sla("bound","premium")
            insert_case("ordinary",None)
            bind_sla("ordinary","policy")
        receipt = json.loads(db.execute("SELECT state FROM crm_support_receipts WHERE key='bound-key'").fetchone()[0])
        self.assertEqual(json.loads(receipt["commercial_scope"]),scope)
        ordinary = json.loads(db.execute("SELECT state FROM crm_support_receipts WHERE key='ordinary-key'").fetchone()[0])
        self.assertNotIn("commercial_scope",ordinary)
        with self.assertRaises(sqlite3.IntegrityError):
            db.execute("UPDATE crm_support_cases SET commercial_scope=NULL WHERE id='bound'")
        expired = {**scope,"as_of":300*nanos,"contract_state":"expired","sla":None}
        insert_case("expired",expired,at=300)
        with self.assertRaises(sqlite3.IntegrityError):
            insert_case("expired-policy",{**expired,"sla":scope["sla"]},at=300)
        self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(),[])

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

    def test_linked_lifecycle_rolls_back_and_preserves_original_receipts(self):
        db = setup(True)
        migrate(db)
        calendar(db)
        policy(db)
        event(db, kind='create', key=None, reason='', request='request-case')
        db.commit()

        def update(version, kind, status, request, reason='', note=''):
            db.execute("""UPDATE crm_support_cases SET version=?,updated_at=?,event_kind=?,status=?,reason=?,note_text=?,
                       idem_key=?,idem_digest=?,request_id=? WHERE tenant=? AND id=? AND version=?""",
                       (version, 200+version, kind, status, reason, note, request, 'd-'+request, request, 't', 'case', version-1))

        with self.assertRaises(sqlite3.IntegrityError):
            with db:
                update(2, 'start', 'in_progress', 'start-2')
                event(db, version=3, case_version=2, kind='start', key=None, reason='', request='start-2')
        self.assertEqual(db.execute("SELECT version,status FROM crm_support_cases").fetchone(), (1, 'open'))
        with db:
            update(2, 'start', 'in_progress', 'start-2')
            event(db, version=2, case_version=2, kind='start', key=None, reason='', request='start-2')
            update(3, 'note', 'in_progress', 'note-3', note='internal')
            update(4, 'resolve', 'resolved', 'resolve-4', reason='resolved')
            event(db, version=3, case_version=4, kind='resolve', key=None, reason='resolved', request='resolve-4')
            update(5, 'reopen', 'open', 'reopen-5', reason='reopened')
            event(db, version=4, case_version=5, kind='reopen', key=None, reason='reopened', request='reopen-5')
        self.assertEqual(db.execute("SELECT kind,case_version FROM crm_support_case_sla_events ORDER BY version").fetchall(),
                         [('create', 1), ('start', 2), ('resolve', 4), ('reopen', 5)])
        self.assertEqual(db.execute("SELECT count(*) FROM crm_support_sla_receipts").fetchone(), (2,))
        self.assertEqual(db.execute("SELECT count(*) FROM crm_audit WHERE request_id='start-2'").fetchone(), (2,))
        self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])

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
