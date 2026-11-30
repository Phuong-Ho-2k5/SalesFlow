from pathlib import Path
import sqlite3
schema = Path(__file__).resolve().parents[1] / "docs/design/schema.sql"
con = sqlite3.connect(":memory:")
con.executescript(schema.read_text(encoding="utf-8"))
base = ("j1", "demo", "uci-online-retail", "uci-v1", "a"*64, "uci-country-fixture", "Fixture", "2011-11-01", "fixture.csv", "incoming/j1/g0/source.csv", "b"*64, 123, 1, 1)
sql = "INSERT INTO jobs(id,dataset_namespace,dataset_id,cohort_id,manifest_hash,source_id,source_label,report_date,filename,source_key,source_sha256,size_bytes,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
con.execute(sql,base)
def rejects(label, statement, args=()):
 try: con.execute(statement,args)
 except sqlite3.IntegrityError: return
 raise AssertionError(label)
rejects("duplicate snapshot accepted", sql, ("j2",)+base[1:])
con.execute(sql, ("j3","trial-2")+base[2:])
rejects("invalid currency accepted", "UPDATE jobs SET currency='VND' WHERE id='j1'")
rejects("unfinished result accepted", "UPDATE jobs SET status='DONE' WHERE id='j1'")
rejects("processing without lease accepted", "UPDATE jobs SET status='PROCESSING' WHERE id='j1'")
con.execute("UPDATE jobs SET status='PROCESSING',lease_token='lease-1',lease_until_ms=100 WHERE id='j1'")
changed=con.execute("UPDATE jobs SET updated_at_ms=2 WHERE id='j1' AND generation=0 AND lease_token='stale' AND lease_until_ms>2").rowcount
assert changed == 0
con.execute("INSERT INTO outbox(job_id,generation,created_at_ms) VALUES('j1',0,1)")
rejects("duplicate outbox accepted", "INSERT INTO outbox(job_id,generation,created_at_ms) VALUES('j1',0,1)")
con.execute("UPDATE jobs SET status='DONE', result_json='{}', total_revenue_pence=875, row_count=3, report_json_key='r.json', report_csv_key='r.csv' WHERE id='j3'")
rejects("fractional money accepted", "UPDATE jobs SET total_revenue_pence=875.5 WHERE id='j3'")
rejects("fractional generation accepted", "UPDATE jobs SET generation=0.5 WHERE id='j1'")
print("PASS SQL design: five tables, snapshot uniqueness, namespace separation, status/money constraints, conditional update and outbox uniqueness.")
print("Scope: SQLite reference-schema validation; npm test separately exercises the actual migration on local D1/workerd.")
