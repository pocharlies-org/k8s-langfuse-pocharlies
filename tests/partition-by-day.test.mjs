import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const partitionUrl = new URL('../k8s/platform/partition-by-day-cronjob.yaml', import.meta.url);
const retentionUrl = new URL('../k8s/platform/retention-cronjob.yaml', import.meta.url);

async function manifest(url) {
  return readFile(url, 'utf8');
}

test('canonical daily DDL: both tables ReplacingMergeTree partitioned by day (SC-7680)', async () => {
  const m = await manifest(partitionUrl);
  assert.match(m, /CREATE TABLE default\.observations_daily[\s\S]*?ENGINE = ReplacingMergeTree\(event_ts, is_deleted\)\n\s*PARTITION BY toYYYYMMDD\(start_time\)\n\s*PRIMARY KEY \(project_id, type, toDate\(start_time\)\)\n\s*ORDER BY \(project_id, type, toDate\(start_time\), id\)\n\s*TTL toDateTime\(start_time\) \+ toIntervalHour\(6\)/);
  assert.match(m, /CREATE TABLE default\.traces_daily[\s\S]*?ENGINE = ReplacingMergeTree\(event_ts, is_deleted\)\n\s*PARTITION BY toYYYYMMDD\(timestamp\)\n\s*PRIMARY KEY \(project_id, toDate\(timestamp\)\)\n\s*ORDER BY \(project_id, toDate\(timestamp\), id\)\n\s*TTL toDateTime\(timestamp\) \+ toIntervalHour\(6\)/);
  assert.doesNotMatch(m, /PARTITION BY toYYYYMM\(/, 'canonical DDL must not keep the monthly partition');
});

test('swap CronJob is suspended, its real run is declared, and it is idempotent (SC-7680)', async () => {
  const m = await manifest(partitionUrl);
  assert.match(m, /name: langfuse-partition-by-day/);
  assert.match(m, /suspend: true/);
  // run real declarado (mesa cto 10-12): DRY_RUN=false con el CronJob suspendido
  assert.match(m, /- name: DRY_RUN\n\s*value: "false"/);
  // same image/secret pattern as the retention cronjob
  assert.match(m, /image: docker\.io\/bitnamilegacy\/clickhouse:25\.2\.1-debian-12-r0/);
  assert.match(m, /name: langfuse-secrets\n\s*key: clickhouse-password/);
  // preflight aborts if live DDL differs from the repo canonical one (no hand DDL)
  assert.match(m, /SHOW CREATE TABLE default\.\$t FORMAT TSVRaw/);
  assert.match(m, /difiere del canonico del repo/);
  // idempotent no-op when both tables are already daily
  assert.match(m, /ya estan particionadas por dia/);
  // atomic rename cut + lossless catch-up + postflight with the 1/3 ceiling check
  assert.match(m, /RENAME TABLE default\.\$1 TO default\.\$\{1\}_pre_daily, default\.\$\{1\}_daily TO default\.\$1/);
  assert.match(m, /INSERT INTO default\.\$t SELECT \* FROM default\.\$\{t\}_pre_daily/);
  assert.match(m, /mem \* 3.*-ge.*techo/);
  // id containment is scoped to the 6h retention window (frozen *_pre_daily still
  // holds TTL-expired unmerged rows; comparing whole tables false-positived 10-12)
  assert.match(m, /ANTI JOIN \(SELECT DISTINCT id FROM default\.\$t\) n ON o\.id = n\.id/);
  assert.match(m, /now\(\) - INTERVAL 6 HOUR/);
});

test('nightly retention cronjob guards the daily partitioning (SC-7680)', async () => {
  const m = await manifest(retentionUrl);
  assert.match(m, /GUARDIA SC-7680/);
  assert.match(m, /SELECT groupArray\(partition_key\) FROM system\.tables WHERE database='default' AND name IN \('observations','traces'\)/);
  assert.match(m, /\*toYYYYMMDD\*toYYYYMMDD\*\) : ;; \*\) echo .*exit 1 ;; esac/, 'guard must exit 1 when a table lost the daily partition');
  // criterion 3: retention.sql still re-declares the TTLs (not rewritten to dodge the partitioning)
  assert.match(m, /ALTER TABLE default\.observations MODIFY TTL toDateTime\(start_time\) \+ toIntervalHour\(6\)/);
  assert.match(m, /ALTER TABLE default\.traces MODIFY TTL toDateTime\(timestamp\) \+ toIntervalHour\(6\)/);
  // criterion 6: the ConfigMap comment tells the truth about who owns the PARTITION BY
  assert.match(m, /El PARTITION BY por dia de observations y traces es NUESTRO/);
  assert.match(m, /partition-by-day-cronjob\.yaml/);
});
