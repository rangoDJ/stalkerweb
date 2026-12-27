// Runs the real server against a small mock portal.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn } from 'child_process'
import fs from 'fs'
import path from 'path'
import os from 'os'
import http from 'http'

const MAC = '00:1A:79:00:00:01'
const PW = 'test-password'
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stalkerweb-srv-'))
let child, portal, base, portalUrl, output = ''
const auth = { Authorization: 'Basic ' + Buffer.from(`app:${PW}`).toString('base64') }

const api = async (p, { method = 'GET', body, headers = auth } = {}) => {
  const r = await fetch(base + p, { method, redirect: 'manual',
    headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) })
  const text = await r.text()
  let json; try { json = JSON.parse(text) } catch { /* not JSON */ }
  return { status: r.status, headers: r.headers, text, json }
}
const listen = (s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)))

beforeAll(async () => {
  let authed = false
  portal = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'), q = u.searchParams
    const js = (v) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ js: v })) }
    if (u.pathname === '/live/1.m3u8') return res.end('#EXTM3U\n#EXTINF:4,\nseg1.ts\n')
    if (u.pathname === '/live/seg1.ts') return res.end(Buffer.alloc(400, 0x47))
    if (u.pathname !== '/server/load.php') return res.end('<html></html>')
    switch (q.get('action')) {
      case 'handshake': authed = false; return js({ token: 'PORTALTOKEN' })
      case 'get_profile': return js({ status: authed ? 0 : 2 })
      case 'do_auth': authed = q.get('login') === 'user' && q.get('password') === 'pw'; return js(authed)
      case 'get_genres': return js([{ id: '1', title: 'news' }])
      case 'get_all_channels': return js({ data: [{ id: 1, name: 'One "HD"', number: 1, tv_genre_id: '1', cmd: `ffmpeg ${portalUrl}/live/1.m3u8` }] })
      case 'create_link': return js({ cmd: `ffmpeg ${portalUrl}/live/1.m3u8` })
      default: return js({ data: [], total_items: 0 })
    }
  })
  portalUrl = `http://127.0.0.1:${await listen(portal)}`
  const probe = http.createServer(); const port = await listen(probe); await new Promise(r => probe.close(r))
  base = `http://127.0.0.1:${port}`
  child = spawn(process.execPath, ['server.js'], { cwd: path.join(import.meta.dirname, '..'),
    env: { ...process.env, PORT: String(port), DATA_DIR: dir, APP_PASSWORD: PW, LOG_LEVEL: 'debug', NO_PROXY: '*' } })
  child.stdout.on('data', d => { output += d }); child.stderr.on('data', d => { output += d })
  for (let i = 0; i < 100; i++) { try { await fetch(base + '/api/health'); return } catch { await new Promise(r => setTimeout(r, 50)) } }
  throw new Error('server did not start:\n' + output)
}, 15000)
afterAll(() => { child?.kill(); portal?.close(); fs.rmSync(dir, { recursive: true, force: true }) })

describe('server', () => {
  it('requires the password, except for the health check', async () => {
    expect((await api('/api/health', { headers: {} })).status).toBe(200)
    for (const p of ['/', '/api/auth/config', '/api/profiles', '/api/m3u', '/proxy/stream/1']) {
      expect((await api(p, { headers: {} })).status, p).toBe(401)
    }
    const r = await api('/api/auth/status')
    expect(r.status).toBe(200)
    expect(r.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('refuses writes coming from another website', async () => {
    const send = (origin) => api('/api/auth/disconnect', { method: 'DELETE', headers: { ...auth, Origin: origin } })
    expect((await send('https://elsewhere.example')).status).toBe(403)
    expect((await send('null')).status).toBe(403)
    expect((await send(base)).status).toBe(200)
  })

  it('answers client errors with the right status', async () => {
    expect((await api('/api/nope')).status).toBe(404)
    const r = await fetch(base + '/api/settings', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{bad' })
    expect(r.status).toBe(400)
    expect((await api('/api/settings', { method: 'POST', body: { download_dir: '/etc' } })).status).toBe(400)
  })

  it('connects, plays, survives a failed connect, and reconnects with the saved password', async () => {
    const ok = await api('/api/auth/connect', { method: 'POST', body: { portal: portalUrl + '/c/', mac: MAC, login: 'user', password: 'pw' } })
    expect(ok.json).toMatchObject({ success: true })
    let list
    for (let i = 0; i < 40; i++) { list = (await api('/api/channels')).json; if (!list.loading) break; await new Promise(r => setTimeout(r, 50)) }
    expect(list.channels).toHaveLength(1)

    // The app asks for a stream, then the player follows it with no credentials.
    const s = (await api('/api/stream/1')).json
    const playlist = await api(s.streamUrl, { headers: {} })
    expect(playlist.status).toBe(200)
    const seg = playlist.text.split('\n').find(l => l.startsWith('http'))
    expect((await fetch(seg)).status).toBe(200)
    expect((await fetch(seg.replace(/sig=./, 'sig=_'))).status).toBe(403)

    const m3u = await api('/api/m3u')
    expect(m3u.text).toContain(`tvg-name="One 'HD'"`)
    expect(m3u.text).toContain('/proxy/stream/1?k=')

    const bad = await api('/api/auth/connect', { method: 'POST', body: { portal: portalUrl + '/c/', mac: MAC, login: 'other', password: 'x' } })
    expect(bad.status).toBe(401)
    expect((await api('/api/auth/status')).json.connected).toBe(true)
    const cfg = (await api('/api/auth/config')).json
    expect(cfg.login).toBe('user')
    expect(cfg.password).toBeUndefined()

    await api('/api/auth/disconnect', { method: 'DELETE' })
    expect((await api('/api/auth/reconnect', { method: 'POST' })).json).toMatchObject({ success: true })
    expect(output).not.toContain('PORTALTOKEN')
    expect(output).not.toContain(MAC)
  }, 20000)

  it('reorders favourite groups', async () => {
    const ids = []
    for (const name of ['A', 'B']) { ids.push((await api('/api/favorites/groups', { method: 'POST', body: { name } })).json.group.id); await new Promise(r => setTimeout(r, 3)) }
    expect((await api('/api/favorites/groups/order', { method: 'PUT', body: { order: ids.reverse() } })).status).toBe(200)
    expect((await api('/api/favorites')).json.groups.map(g => g.name)).toEqual(['B', 'A'])
  })

  it('locks out repeated wrong passwords', async () => {
    const wrong = { Authorization: 'Basic ' + Buffer.from('app:nope').toString('base64') }
    let last; for (let i = 0; i < 21; i++) last = await api('/api/settings', { headers: wrong })
    expect(last.status).toBe(429)
  })
})
