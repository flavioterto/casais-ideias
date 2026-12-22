// Servidor da app de ideias do Grupo Casais: serve o index.html e uma API JSON.
// Dados em SQLite (node:sqlite, sem dependências) em DATA_DIR (/data no Docker).
// Painel em /admin com dois perfis (variáveis de ambiente), sessão em cookie httpOnly:
//   ADMIN_USER + ADMIN_PASSWORD  → gestão (vê ideias e equipas, muda o estado)
//   SUPER_USER + SUPER_PASSWORD  → super-administrador (também edita e apaga ideias, participantes e equipas)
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
const SUPER_USER = process.env.SUPER_USER || ''
const SUPER_PASSWORD = process.env.SUPER_PASSWORD || ''
// atrás do proxy do Coolify o IP real vem em X-Forwarded-For
const TRUST_PROXY = process.env.TRUST_PROXY !== '0'
const COOKIE_SECURE = process.env.COOKIE_SECURE !== '0'
const SESSION_HOURS = 12
const MESAS = 10
// temas com mais de um grupo: equipas extra com id próprio (QR ?u=TEMA&g=GRUPO); 11 = mesa 1.2, 12 = mesa 2.2
const GRUPOS_EXTRA = [{ id: 11, tema: 1, grupo: 2 }, { id: 12, tema: 2, grupo: 2 }]
const temaDe = (id) => GRUPOS_EXTRA.find((g) => g.id === id)?.tema ?? id
const TEAM_IDS = [...Array.from({ length: MESAS }, (_, i) => i + 1), ...GRUPOS_EXTRA.map((g) => g.id)].sort((a, b) => temaDe(a) - temaDe(b) || a - b)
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
  -- quem abre o formulário e se regista fica participante da equipa (mesa)
  CREATE TABLE IF NOT EXISTS participants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mesa INTEGER NOT NULL,
    firstname TEXT NOT NULL, lastname TEXT NOT NULL, email TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE (mesa, email)
  );
  -- tabela antiga (registo «Junto-me»), já não usada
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
  if (!TEAM_IDS.includes(n)) throw bad('Mesa inválida')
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
const sessionKey = createHash('sha256').update(['casais-ideias', ADMIN_USER, ADMIN_PASSWORD, SUPER_USER, SUPER_PASSWORD].join(':')).digest()
const sign = (exp, role) => createHmac('sha256', sessionKey).update(`${exp}.${role}`).digest('base64url')
// devolve 'gestao', 'super' ou null
function roleOf(req) {
  const m = /(?:^|;\s*)casais_sessao=(\d+)\.(gestao|super)\.([\w-]+)/.exec(req.headers.cookie || '')
  if (!m || Number(m[1]) < Date.now()) return null
  if (m[2] === 'gestao' && !ADMIN_PASSWORD) return null
  if (m[2] === 'super' && !SUPER_PASSWORD) return null
  const a = Buffer.from(m[3]), b = Buffer.from(sign(m[1], m[2]))
  return a.length === b.length && timingSafeEqual(a, b) ? m[2] : null
}
function sessionCookie(value, maxAge) {
  return `casais_sessao=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${COOKIE_SECURE ? '; Secure' : ''}`
}
function same(given, expected) {
  const a = createHash('sha256').update(String(given)).digest(), b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}
// sem ADMIN_USER definido só conta a palavra-passe
function login(user, password) {
  const u = String(user).trim().toLowerCase()
  if (SUPER_USER && SUPER_PASSWORD && same(u, SUPER_USER.toLowerCase()) & same(password, SUPER_PASSWORD)) return 'super'
  if (ADMIN_PASSWORD && (ADMIN_USER ? same(u, ADMIN_USER.toLowerCase()) : true) & same(password, ADMIN_PASSWORD)) return 'gestao'
  return null
}

// ── operações ────────────────────────────────────────────────────────────────
const upsertParticipant = db.prepare(`INSERT INTO participants (mesa, firstname, lastname, email, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT (mesa, email) DO UPDATE SET firstname = excluded.firstname, lastname = excluded.lastname, updated_at = excluded.updated_at`)
function register(b) {
  const p = person(b), n = mesa(b.universo), now = new Date().toISOString()
  upsertParticipant.run(n, p.firstname, p.lastname, p.email, now, now)
  return { registered: true }
}
function ideaFields(b) {
  const row = {
    problema: text(b.problema, 'o problema', 4000), inspiracao: text(b.inspiracao, 'a inspiração', 4000),
    mudanca: text(b.mudanca, 'a mudança', 4000), teste: text(b.teste, 'o teste', 4000),
  }
  const pv = Array.isArray(b.portaVozes) ? b.portaVozes : []
  if (pv.length > 2) throw bad('No máximo dois porta-vozes')
  const portaVozes = pv.map((v) => text(v, 'porta-voz', 120, { required: false })).filter(Boolean)
  if (!portaVozes.length) throw bad('Indiquem pelo menos um porta-voz')
  return { ...row, portaVozes }
}
function createIdea(b) {
  const p = person(b), universo = mesa(b.universo), f = ideaFields(b)
  const now = new Date().toISOString()
  db.exec('BEGIN')
  try {
    const r = db.prepare(`INSERT INTO ideas (ref, universo, firstname, lastname, email, problema, inspiracao, mudanca, teste, porta_vozes, created_at)
      VALUES ('?', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(universo, p.firstname, p.lastname, p.email, f.problema, f.inspiracao, f.mudanca, f.teste, JSON.stringify(f.portaVozes), now)
    const seq = Number(r.lastInsertRowid)
    const ref = `CAS-${now.slice(2, 4)}-${String(seq).padStart(4, '0')}`
    db.prepare('UPDATE ideas SET ref = ? WHERE seq = ?').run(ref, seq)
    upsertParticipant.run(universo, p.firstname, p.lastname, p.email, now, now)
    db.exec('COMMIT')
    return { id: ref }
  } catch (err) { db.exec('ROLLBACK'); throw err }
}
const participantsOf = (n) => db.prepare('SELECT id, mesa, firstname, lastname, email, created_at AS createdAt FROM participants WHERE mesa = ? ORDER BY id').all(n)
function listIdeas() {
  return db.prepare('SELECT * FROM ideas ORDER BY seq DESC').all().map((i) => ({
    id: i.ref, universo: i.universo, firstname: i.firstname, lastname: i.lastname, email: i.email,
    problema: i.problema, inspiracao: i.inspiracao, mudanca: i.mudanca, teste: i.teste,
    portaVozes: JSON.parse(i.porta_vozes), status: i.status, createdAt: i.created_at,
    equipa: participantsOf(i.universo).map((m) => ({ ...m, role: m.email === i.email ? 'autor' : 'membro' })),
  }))
}
function listTeams() {
  const teams = []
  for (const n of TEAM_IDS) {
    const participantes = participantsOf(n)
    const ideias = db.prepare('SELECT ref, status FROM ideas WHERE universo = ? ORDER BY seq').all(n).map((i) => ({ id: i.ref, status: i.status }))
    teams.push({ mesa: n, participantes, ideias })
  }
  return teams
}
function setStatus(ref, status) {
  if (!STATES.includes(status)) throw bad('Estado inválido')
  const r = db.prepare('UPDATE ideas SET status = ? WHERE ref = ?').run(status, String(ref))
  if (!Number(r.changes)) throw new HttpError(404, 'Ideia não encontrada', 'NOT_FOUND')
  return { ok: true }
}
// só super-administrador
function editIdea(ref, b) {
  const idea = db.prepare('SELECT seq FROM ideas WHERE ref = ?').get(String(ref))
  if (!idea) throw new HttpError(404, 'Ideia não encontrada', 'NOT_FOUND')
  const f = ideaFields(b), universo = mesa(b.universo)
  db.prepare('UPDATE ideas SET universo = ?, problema = ?, inspiracao = ?, mudanca = ?, teste = ?, porta_vozes = ? WHERE seq = ?')
    .run(universo, f.problema, f.inspiracao, f.mudanca, f.teste, JSON.stringify(f.portaVozes), idea.seq)
  return { ok: true }
}
function deleteIdea(ref) {
  const r = db.prepare('DELETE FROM ideas WHERE ref = ?').run(String(ref))
  if (!Number(r.changes)) throw new HttpError(404, 'Ideia não encontrada', 'NOT_FOUND')
  return { ok: true }
}
function editParticipant(id, b) {
  const p = person(b), n = mesa(b.mesa)
  try {
    const r = db.prepare('UPDATE participants SET mesa = ?, firstname = ?, lastname = ?, email = ?, updated_at = ? WHERE id = ?').run(n, p.firstname, p.lastname, p.email, new Date().toISOString(), Number(id))
    if (!Number(r.changes)) throw new HttpError(404, 'Participante não encontrado', 'NOT_FOUND')
  } catch (err) {
    if (/UNIQUE/.test(String(err.message))) throw new HttpError(409, 'Esse email já está nessa equipa', 'DUPLICATE')
    throw err
  }
  return { ok: true }
}
function deleteParticipant(id) {
  const r = db.prepare('DELETE FROM participants WHERE id = ?').run(Number(id))
  if (!Number(r.changes)) throw new HttpError(404, 'Participante não encontrado', 'NOT_FOUND')
  return { ok: true }
}
function deleteTeam(n) {
  n = mesa(n)
  db.exec('BEGIN')
  try {
    const a = db.prepare('DELETE FROM participants WHERE mesa = ?').run(n)
    const b = db.prepare('DELETE FROM ideas WHERE universo = ?').run(n)
    db.exec('COMMIT')
    return { ok: true, participantes: Number(a.changes), ideias: Number(b.changes) }
  } catch (err) { db.exec('ROLLBACK'); throw err }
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
function requireAdmin(req) { const r = roleOf(req); if (!r) throw new HttpError(401, 'Sessão do painel em falta', 'AUTH'); return r }
function requireSuper(req) { if (requireAdmin(req) !== 'super') throw new HttpError(403, 'Só o super-administrador pode fazer isto', 'FORBIDDEN') }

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
  if (method === 'POST' && path === '/api/ideas') { rateLimit(ip, 'write', 600, 60_000); return send(res, 201, { ok: true, ...createIdea(await readJson(req)) }) }
  if (method === 'POST' && path === '/api/participants') { rateLimit(ip, 'write', 600, 60_000); return send(res, 200, { ok: true, ...register(await readJson(req)) }) }
  if (method === 'POST' && path === '/api/login') {
    rateLimit(ip, 'login', 10, 60_000)
    const b = await readJson(req)
    const role = login(b.user || '', b.password || '')
    if (!role) throw new HttpError(401, 'Utilizador ou palavra-passe errados', 'AUTH')
    const exp = Date.now() + SESSION_HOURS * 3600_000
    return send(res, 200, { ok: true, role }, { 'Set-Cookie': sessionCookie(`${exp}.${role}.${sign(exp, role)}`, SESSION_HOURS * 3600) })
  }
  if (method === 'POST' && path === '/api/logout') return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) })
  if (method === 'GET' && path === '/api/admin/me') return send(res, 200, { ok: true, role: requireAdmin(req) })
  if (method === 'GET' && path === '/api/admin/ideas') { requireAdmin(req); return send(res, 200, { ok: true, ideas: listIdeas() }) }
  if (method === 'GET' && path === '/api/admin/teams') { requireAdmin(req); return send(res, 200, { ok: true, teams: listTeams() }) }
  if ((m = /^\/api\/admin\/ideas\/([\w-]{1,30})$/.exec(path))) {
    if (method === 'PATCH') {
      const b = await readJson(req)
      if (Object.keys(b).length === 1 && 'status' in b) { requireAdmin(req); return send(res, 200, setStatus(m[1], b.status)) }
      requireSuper(req); return send(res, 200, editIdea(m[1], b))
    }
    if (method === 'DELETE') { requireSuper(req); return send(res, 200, deleteIdea(m[1])) }
  }
  if ((m = /^\/api\/admin\/participants\/(\d{1,9})$/.exec(path))) {
    if (method === 'PATCH') { requireSuper(req); return send(res, 200, editParticipant(m[1], await readJson(req))) }
    if (method === 'DELETE') { requireSuper(req); return send(res, 200, deleteParticipant(m[1])) }
  }
  if (method === 'DELETE' && (m = /^\/api\/admin\/teams\/(\d{1,2})$/.exec(path))) { requireSuper(req); return send(res, 200, deleteTeam(m[1])) }
  return send(res, 404, { ok: false, error: 'Não encontrado' })
}

createServer((req, res) => {
  handle(req, res).catch((err) => {
    const status = err instanceof HttpError ? err.status : 500
    if (status === 500) console.error(err)
    if (!res.headersSent) send(res, status, { ok: false, error: status === 500 ? 'Erro no servidor' : err.message, code: err.code || 'ERROR' })
  })
}).listen(PORT, '0.0.0.0', () => console.log(`casais-ideias a ouvir em :${PORT} (dados em ${DATA_DIR})`))
