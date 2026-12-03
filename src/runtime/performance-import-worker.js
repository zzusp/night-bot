import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { workerData } from 'node:worker_threads'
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

const file = join(workerData, PERFORMANCE_LEGACY_FILE)
if (!regularPerformanceFile(file)) throw new Error('performance_legacy_file_missing')
const { tables } = documentSchema.parse(JSON.parse(readFileSync(file, 'utf8')))
const store = openPerformanceDatabase(workerData)
try { store.importLegacy('diagnostics-json', projections(tables.scheduler)) } finally { store.close() }
