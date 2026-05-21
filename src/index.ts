import { Hono } from 'hono'
import { CcrDatabase } from './db'
import { mountRoutes } from './routes'

/** Hono 应用实例。 */
const app = new Hono()

/** SQLite backed CCR 数据仓库。 */
const db = new CcrDatabase()

// 所有 route 都只依赖 HTTP/SSE 与 SQLite，不依赖 Claude Code SDK。
mountRoutes(app, db)

export default app
