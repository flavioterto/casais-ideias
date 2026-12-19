// Servidor da app de ideias do Grupo Casais: serve o index.html e uma API JSON.
// Dados em SQLite (node:sqlite, sem dependências) em DATA_DIR (/data no Docker).
// Painel em /admin, protegido por ADMIN_USER + ADMIN_PASSWORD (variáveis de ambiente) com cookie httpOnly.
import { createServer } from 'node:http'
import { readFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHmac, createHash, timingSafeEqual } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.PORT || 3000)
const DATA_DIR = process.env.DATA_DIR || '/data'
const ADMIN_USER = process.env.ADMIN_USER || ''
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || ''
// atrás do proxy do Coolify o IP real vem em X-Forwarded-For
const TRUST_PROXY = process.env.TRUST_PROXY !== '0'
const COOKIE_SECURE = process.env.COOKIE_SECURE !== '0'
const SESSION_HOURS = 12
const MESAS = 10
const STATES = ['Nova', 'Em análise', 'Selecionada para discussão']

if (!ADMIN_PASSWORD || ADMIN_PASSWORD.length < 10) {
  console.error('ADMIN_PASSWORD em falta ou com menos de 10 caracteres: o painel fica fechado.')
}

mkdirSync(DATA_DIR, { recursive: true })
const db = new DatabaseSync(join(DATA_DIR, 'casais-ideias.sqlite'))
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS ideas (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    ref TEXT NOT NULL UNIQUE,
    universo INTEGER NOT NULL,
    firstname TEXT NOT NULL, lastname TEXT NOT NULL, email TEXT NOT NULL,
    problema TEXT NOT NULL, inspiracao TEXT NOT NULL, mudanca TEXT NOT NULL, teste TEXT NOT NULL,
    porta_vozes TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'Nova',
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS members (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    idea_seq INTEGER NOT NULL REFERENCES ideas(seq) ON DELETE CASCADE,
    firstname TEXT NOT NULL, lastname TEXT NOT NULL, email TEXT NOT NULL,
    role TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (idea_seq, email)
  );
`)

// ── validação ────────────────────────────────────────────────────────────────
class HttpError extends Error { constructor(status, message, code) { super(message); this.status = status; this.code = code } }
const bad = (msg) => new HttpError(400, msg, 'INVALID')
function text(v, name, max, { required = true } = {}) {
  const s = typeof v === 'string' ? v.trim() : ''
  if (required && !s) throw bad(`Campo em falta: ${name}`)
  if (s.length > max) throw bad(`Campo demasiado longo: ${name}`)
  return s
}
function email(v) {
  const s = text(v, 'email', 160).toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) throw bad('Email inválido')
  return s
}
function mesa(v) {
  const n = Number(v)
  if (!Number.isInteger(n) || n < 1 || n > MESAS) throw bad('Mesa inválida')
  return n
}
const person = (b) => ({ firstname: text(b.firstname, 'primeiro nome', 65), lastname: text(b.lastname, 'último nome', 65), email: email(b.email) })

// ── limite de pedidos (memória, por IP) ──────────────────────────────────────
const buckets = new Map()
function rateLimit(ip, kind, max, windowMs) {
  const key = `${kind}:${ip}`, now = Date.now()
  const b = buckets.get(key)
  if (!b || now - b.start > windowMs) { buckets.set(key, { start: now, n: 1 }); return }
  if (++b.n > max) throw new HttpError(429, 'Demasiados pedidos. Tentem daqui a um minuto.', 'RATE')
}
setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now - b.start > 600_000) buckets.delete(k) }, 600_000).unref()
const clientIp = (req) => (TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '?'

// ── sessão do painel: cookie assinado com uma chave derivada da palavra-passe ─
const sessionKey = createHash('sha256').update('casais-ideias:' + ADMIN_USER + ':' + ADMIN_PASSWORD).digest()
const sign = (exp) => createHmac('sha256', sessionKey).update(String(exp)).digest('base64url')
function isAdmin(req) {
  if (!ADMIN_PASSWORD) return false
  const m = /(?:^|;\s*)casais_sessao=(\d+)\.([\w-]+)/.exec(req.headers.cookie || '')
  if (!m || Number(m[1]) < Date.now()) return false
  const a = Buffer.from(m[2]), b = Buffer.from(sign(m[1]))
  return a.length === b.length && timingSafeEqual(a, b)
}
function sessionCookie(value, maxAge) {
  return `casais_sessao=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${COOKIE_SECURE ? '; Secure' : ''}`
}
function same(given, expected) {
  const a = createHash('sha256').update(String(given)).digest(), b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}
// sem ADMIN_USER definido só conta a palavra-passe
function credentialsOk(user, password) {
  if (!ADMIN_PASSWORD) return false
  const userOk = ADMIN_USER ? same(String(user).trim().toLowerCase(), ADMIN_USER.toLowerCase()) : true
  return same(password, ADMIN_PASSWORD) && userOk
}

// ── operações ────────────────────────────────────────────────────────────────
const insertMember = db.prepare('INSERT OR IGNORE INTO members (idea_seq, firstname, lastname, email, role, created_at) VALUES (?, ?, ?, ?, ?, ?)')
function createIdea(b) {
  const p = person(b)
  const row = {
    universo: mesa(b.universo),
    problema: text(b.problema, 'o problema', 4000), inspiracao: text(b.inspiracao, 'a inspiração', 4000),
    mudanca: text(b.mudanca, 'a mudança', 4000), teste: text(b.teste, 'o teste', 4000),
  }
  const pv = Array.isArray(b.portaVozes) ? b.portaVozes : []
  if (pv.length > 2) throw bad('No máximo dois porta-vozes')
  const portaVozes = pv.map((v) => text(v, 'porta-voz', 120, { required: false })).filter(Boolean)
  if (!portaVozes.length) throw bad('Indiquem pelo menos um porta-voz')
  const now = new Date().toISOString()
  db.exec('BEGIN')
  try {
    const r = db.prepare(`INSERT INTO ideas (ref, universo, firstname, lastname, email, problema, inspiracao, mudanca, teste, porta_vozes, created_at)
      VALUES ('?', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(row.universo, p.firstname, p.lastname, p.email, row.problema, row.inspiracao, row.mudanca, row.teste, JSON.stringify(portaVozes), now)
    const seq = Number(r.lastInsertRowid)
    const ref = `CAS-${now.slice(2, 4)}-${String(seq).padStart(4, '0')}`
    db.prepare('UPDATE ideas SET ref = ? WHERE seq = ?').run(ref, seq)
    insertMember.run(seq, p.firstname, p.lastname, p.email, 'autor', now)
    db.exec('COMMIT')
    return { id: ref }
  } catch (err) { db.exec('ROLLBACK'); throw err }
}
function joinIdea(ref, b) {
  const p = person(b)
  const idea = db.prepare('SELECT seq FROM ideas WHERE ref = ?').get(String(ref))
  if (!idea) throw new HttpError(404, 'Ideia não encontrada', 'NOT_FOUND')
  const r = insertMember.run(idea.seq, p.firstname, p.lastname, p.email, 'membro', new Date().toISOString())
  return { joined: true, already: Number(r.changes) === 0 }
}
// público: só o mínimo para cada um reconhecer a ideia da sua mesa
function ideasOfMesa(n) {
  return db.prepare('SELECT ref AS id, firstname, created_at AS createdAt FROM ideas WHERE universo = ? ORDER BY seq DESC').all(mesa(n)).map((r) => ({ ...r }))
}
function listIdeas() {
  const members = db.prepare('SELECT idea_seq, firstname, lastname, email, role, created_at AS createdAt FROM members ORDER BY id').all()
  return db.prepare('SELECT * FROM ideas ORDER BY seq DESC').all().map((i) => ({
    id: i.ref, universo: i.universo, firstname: i.firstname, lastname: i.lastname, email: i.email,
    problema: i.problema, inspiracao: i.inspiracao, mudanca: i.mudanca, teste: i.teste,
    portaVozes: JSON.parse(i.porta_vozes), status: i.status, createdAt: i.created_at,
    equipa: members.filter((m) => m.idea_seq === i.seq).map(({ idea_seq, ...m }) => ({ ...m })),
  }))
}
function setStatus(ref, status) {
  if (!STATES.includes(status)) throw bad('Estado inválido')
  const r = db.prepare('UPDATE ideas SET status = ? WHERE ref = ?').run(status, String(ref))
  if (!Number(r.changes)) throw new HttpError(404, 'Ideia não encontrada', 'NOT_FOUND')
  return { ok: true }
}

// ── HTTP ─────────────────────────────────────────────────────────────────────
// o index.html funciona sozinho (GitHub Pages, demonstração); aqui recebe o endereço da API
const INDEX = readFileSync(join(ROOT, 'index.html'), 'utf8').replace('</head>', '<script>window.CASAIS_API="/api"</script></head>')
const SECURITY_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY' }
function send(res, status, body, headers = {}) {
  const json = typeof body !== 'string'
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': json ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...headers })
  res.end(json ? JSON.stringify(body) : body)
}
async function readJson(req) {
  if (!String(req.headers['content-type'] || '').includes('application/json')) throw bad('Esperava JSON')
  let size = 0; const chunks = []
  for await (const c of req) { size += c.length; if (size > 64 * 1024) throw new HttpError(413, 'Pedido demasiado grande', 'TOO_BIG'); chunks.push(c) }
  try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (v && typeof v === 'object') return v } catch {}
  throw bad('JSON inválido')
}
function requireAdmin(req) { if (!isAdmin(req)) throw new HttpError(401, 'Sessão do painel em falta', 'AUTH') }

async function handle(req, res) {
  const url = new URL(req.url, 'http://x')
  const path = url.pathname, ip = clientIp(req), method = req.method
  if (path === '/healthz') { db.prepare('SELECT 1').get(); return send(res, 200, { ok: true }) }
  if ((path === '/' || path === '/index.html' || path === '/admin' || path === '/admin/') && (method === 'GET' || method === 'HEAD')) return send(res, 200, INDEX)
  if (!path.startsWith('/api/')) return send(res, 404, { ok: false, error: 'Não encontrado' })
  // pedidos de escrita só da própria página (o cookie já é SameSite=Strict)
  if (method !== 'GET' && req.headers.origin) {
    let host = ''
    try { host = new URL(req.headers.origin).host } catch {}
    if (host !== req.headers.host) throw new HttpError(403, 'Origem não permitida', 'ORIGIN')
  }
  let m
  if (method === 'POST' && path === '/api/ideas') { rateLimit(ip, 'write', 120, 60_000); return send(res, 201, { ok: true, ...createIdea(await readJson(req)) }) }
  if (method === 'POST' && (m = /^\/api\/ideas\/([\w-]{1,30})\/join$/.exec(path))) { rateLimit(ip, 'write', 120, 60_000); return send(res, 200, { ok: true, ...joinIdea(m[1], await readJson(req)) }) }
  if (method === 'GET' && (m = /^\/api\/mesas\/(\d{1,2})\/ideas$/.exec(path))) { rateLimit(ip, 'read', 300, 60_000); return send(res, 200, { ok: true, ideas: ideasOfMesa(m[1]) }) }
  if (method === 'POST' && path === '/api/login') {
    rateLimit(ip, 'login', 10, 60_000)
    const b = await readJson(req)
    if (!credentialsOk(b.user || '', b.password || '')) throw new HttpError(401, 'Utilizador ou palavra-passe errados', 'AUTH')
    const exp = Date.now() + SESSION_HOURS * 3600_000
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(`${exp}.${sign(exp)}`, SESSION_HOURS * 3600) })
  }
  if (method === 'POST' && path === '/api/logout') return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) })
  if (method === 'GET' && path === '/api/admin/ideas') { requireAdmin(req); return send(res, 200, { ok: true, ideas: listIdeas() }) }
  if (method === 'PATCH' && (m = /^\/api\/admin\/ideas\/([\w-]{1,30})$/.exec(path))) { requireAdmin(req); return send(res, 200, setStatus(m[1], (await readJson(req)).status)) }
  return send(res, 404, { ok: false, error: 'Não encontrado' })
}

createServer((req, res) => {
  handle(req, res).catch((err) => {
    const status = err instanceof HttpError ? err.status : 500
    if (status === 500) console.error(err)
    if (!res.headersSent) send(res, status, { ok: false, error: status === 500 ? 'Erro no servidor' : err.message, code: err.code || 'ERROR' })
  })
}).listen(PORT, '0.0.0.0', () => console.log(`casais-ideias a ouvir em :${PORT} (dados em ${DATA_DIR})`))
