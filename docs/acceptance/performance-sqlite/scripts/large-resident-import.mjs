import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, open, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openNativeDomains } from '../../../../src/native-domain.js'
import { openResidentStore, residentDomainSpec } from '../../../../packages/dingtalk-core/store.js'
import { PERFORMANCE_SQLITE_FILE } from '../../../../src/runtime/performance-sqlite.js'

const count = Number(process.argv[2] ?? 1_000_000)
assert.ok(Number.isSafeInteger(count) && count >= 10_000)
const root = await mkdtemp(join(tmpdir(), 'night-perf-resident-'))
const file = join(root, residentDomainSpec.name + '.json')
const digest = async () => {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}
let domains, store, heartbeat
try {
  const fd = await open(file, 'wx', 0o600)
  try {
    const header = JSON.stringify({ unit: { name: residentDomainSpec.name, version: residentDomainSpec.version }, global: null })
    await fd.writeFile(header.slice(0, -1) + ',"tables":{"scheduler":{"runtime":{"tasks":[]},"performance:bench":{"tasks":[],"performanceProjection":{"observedSince":"2026-11-12T02:00:00.000Z","buckets":{},"sessions":{},"nativeSessions":{"bench":{"models":{},"tools":{},"seen":[')
    for (let offset = 0; offset < count; offset += 10000) {
      const lines = Array.from({ length: Math.min(10000, count - offset) }, (_, i) =>
        JSON.stringify((offset + i).toString(16).padStart(64, '0')))
      await fd.writeFile((offset ? ',' : '') + lines.join(','))
    }
    await fd.writeFile(']}}}}}}}')
  } finally { await fd.close() }
  const before = await digest()
  domains = await openNativeDomains({ root })
  const start = performance.now()
  store = await openResidentStore(domains)
  const storeReadyMs = performance.now() - start
  assert.equal(store.listPerformance().diagnostics.reason, 'diagnostic-storage-migrating')
  let beats = 0, maxIntervalMs = 0, heartbeatAt = performance.now()
  heartbeat = setInterval(() => {
    const now = performance.now()
    maxIntervalMs = Math.max(maxIntervalMs, now - heartbeatAt)
    heartbeatAt = now
    assert.deepEqual(domains.get(residentDomainSpec.name).table('scheduler').get('runtime').tasks, [])
    beats++
  }, 10)
  await store.whenPerformanceReady()
  clearInterval(heartbeat)
  const diagnosticsReadyMs = performance.now() - start
  assert.ok(beats > 0, 'business reads must run while the legacy snapshot is being imported')
  assert.equal(store.listPerformance().diagnostics.available, true)
  const db = new DatabaseSync(join(root, PERFORMANCE_SQLITE_FILE), { readOnly: true })
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM observations').get().n, count)
    assert.deepEqual(db.prepare('SELECT source FROM migration_receipts ORDER BY source').all().map(row => row.source),
      ['diagnostics-json', 'resident-json'])
  } finally { db.close() }
  assert.equal(await digest(), before)
  console.log(JSON.stringify({ legacyBytes: (await stat(file)).size, migrated: count, storeReadyMs,
    diagnosticsReadyMs, beats, maxIntervalMs, oldFileUnchanged: true }, null, 2))
} finally {
  clearInterval(heartbeat)
  await store?.close()
  await domains?.closeAll()
  await rm(root, { recursive: true, force: true })
}
