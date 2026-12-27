import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { Readable } from 'stream'

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'stalkerweb-downloads-'))

afterAll(() => fs.rmSync(TMP_DIR, { recursive: true, force: true }))

// Shaped like VodPage's downloadSeason(): every episode repeats the show's cmd.
const season = (count) => Array.from({ length: count }, (_, i) => ({
  videoId: '12345',
  cmd: 'eyJ0eXBlIjoic2VyaWVzIn0='.repeat(8),
  series: String(i + 1),
  seasonId: '678',
  episodeId: String(900000 + i),
  title: `Episode ${i + 1}`,
  seriesTitle: 'A Long Running Show',
}))

describe('POST /api/downloads body size', () => {
  let server, base

  beforeAll(async () => {
    process.env.PORT = '0'
    process.env.DATA_DIR = TMP_DIR
    const { default: app } = await import('../server.js')
    server = app.listen(0, '127.0.0.1')
    await new Promise(r => server.once('listening', r))
    base = `http://127.0.0.1:${server.address().port}`
  })

  afterAll(() => server?.close())

  const post = (url, items) => fetch(base + url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items }),
  })

  // No portal is connected here, so reaching the route means a 503 from its guard.
  it('accepts a season of 2000 episodes', async () => {
    const items = season(2000)
    expect(JSON.stringify({ items }).length).toBeGreaterThan(100 * 1024)
    const res = await post('/api/downloads', items)
    expect(await res.json()).toEqual({ error: expect.stringContaining('Not connected') })
    expect(res.status).toBe(503)
  })

  it('keeps the default limit on other routes', async () => {
    const res = await post('/api/favorites', season(2000))
    expect((await res.json()).error).toContain('too large')
  })
})

describe('DownloadManager session hold', () => {
  it('holds the portal session while each job runs and releases it afterwards', async () => {
    const { default: DownloadManager } = await import('../downloads/DownloadManager.js')
    let held = 0
    const heldDuringFetch = []
    const appState = {
      holdSession: () => { held++; return () => { held-- } },
      vodManager: { getStreamUrl: async (_v, _c, series) => {
        if (series === 2) throw new Error('no link')
        return `http://203.0.113.10/${series}.mp4`
      } },
      client: { isPortalUrl: () => true, getHttpClient: () => ({ get: async () => {
        heldDuringFetch.push(held)
        return { status: 200, headers: {}, data: Readable.from([Buffer.from('video')]) }
      } }) },
    }
    const manager = new DownloadManager(appState, () => path.join(TMP_DIR, 'out'))
    manager.enqueue(season(3))

    await vi.waitFor(() => {
      expect(manager.list().map(j => j.status)).toEqual(['done', 'error', 'done'])
    })
    expect(heldDuringFetch).toEqual([1, 1])
    expect(held).toBe(0)
  })
})
