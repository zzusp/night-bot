import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { performanceProjectionSchema } from '../../packages/dingtalk-core/performance.js'
import { openPerformanceDatabase, PERFORMANCE_LEGACY_FILE, regularPerformanceFile } from './performance-sqlite.js'

const documentSchema = z.object({
  unit: z.object({ name: z.literal('night_performance'), version: z.literal(1) }),
  tables: z.object({ scheduler: z.record(z.string(), z.unknown()).default({}) }),
})
const rowSchema = z.object({ tasks: z.array(z.never()), performanceProjection: performanceProjectionSchema })

function* projections(rows) {
  for (const [key, row] of Object.entries(rows)) {
    const { performanceProjection } = rowSchema.parse(row)
    if (key.startsWith('performance:')) yield [key, performanceProjection]
  }
}

// Bound the read even if the file grows between stat and read. A rejected
// migration leaves the source and the transaction receipt untouched.
const root = process.argv[2]
const file = join(root, PERFORMANCE_LEGACY_FILE)
if (!regularPerformanceFile(file)) throw new Error('performance_legacy_file_missing')
function readLegacy(file) {
  const fd = openSync(file, 'r')
  try {
    const { size } = fstatSync(fd)
    if (size > 256 * 1024 * 1024) throw new Error('performance_legacy_file_too_large')
    // This is an admission estimate, not a process RSS ceiling. V8's old
    // heap limit does not account for input buffers, SQLite, or native memory.
    if (process.availableMemory() < size * 4 + 64 * 1024 * 1024) throw new Error('performance_legacy_memory_unavailable')
    const bytes = Buffer.allocUnsafe(size + 1)
    let read = 0
    while (read < bytes.length) {
      const size = readSync(fd, bytes, read, Math.min(bytes.length - read, 64 * 1024), null)
      if (!size) break
      read += size
    }
    if (read !== bytes.length - 1) throw new Error('performance_legacy_file_changed')
    return JSON.parse(bytes.toString('utf8', 0, read))
  } finally { closeSync(fd) }
}
const { tables } = documentSchema.parse(readLegacy(file))
const store = openPerformanceDatabase(root)
try { store.importLegacy('diagnostics-json', projections(tables.scheduler)) } finally { store.close() }
