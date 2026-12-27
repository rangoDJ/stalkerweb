import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import os from 'os'
import http from 'http'
import axios from 'axios'
import ChannelManager from '../stalker/ChannelManager.js'
import GuideManager from '../stalker/GuideManager.js'
import VodManager from '../stalker/VodManager.js'
import CacheManager from '../cache/CacheManager.js'
import LogoManager from '../logos/LogoManager.js'
import outbound from '../lib/outbound.js'
import downloadDir from '../lib/downloadDir.js'
import redact from '../lib/redact.js'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'stalkerweb-reg-'))

describe('ChannelManager loading', () => {
  it('leaves the loading state and can retry after a failure', async () => {
    let fail = true
    const cm = new ChannelManager({
      getBasePath: () => 'http://p.example/',
      itvGetGenres: async () => ({ js: [{ id: 5, title: 'news' }] }),
      itvGetAllChannels: async () => { if (fail) throw new Error('timeout'); return { js: { data: [{ id: 1, name: 'X', tv_genre_id: 5 }] } } },
      itvGetOrderedList: async () => ({ js: { data: [], total_items: 0 } }),
    }, tmp())
    await expect(cm.loadChannels()).rejects.toThrow('timeout')
    expect(cm.getProgress().loading).toBe(false)
    fail = false
    await cm.loadChannels()
    expect(cm.getChannels()[0].genre).toBe('News') // numeric genre id
    fail = true
    await expect(cm.loadChannels()).rejects.toThrow()
    expect(cm.getChannel('1').name).toBe('X')      // failed reload keeps the list
  })

  it('loads page by page when the portal never returns the full list', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, name: `C${i + 1}`, number: i + 1, tv_genre_id: 5 }))
    const cm = new ChannelManager({
      getBasePath: () => 'http://p.example/',
      itvGetGenres: async () => ({ js: [{ id: 5, title: 'news' }] }),
      itvGetAllChannels: async () => { throw new Error('timeout of 10000ms exceeded') },
      itvGetOrderedList: async (_g, p) => ({ js: { total_items: 30, max_page_items: 14, data: rows.slice((p - 1) * 14, p * 14) } }),
    }, tmp())
    await cm.loadChannels()
    expect(cm.getChannels()).toHaveLength(30)
    expect(cm.getChannel('30').genre).toBe('News')
    expect(cm.getProgress()).toMatchObject({ loading: false, channelCount: 30 })
  })
})

describe('GuideManager cache', () => {
  const client = (name, calls) => ({
    getBasePath: () => `http://${name}/`,
    itvGetEPGInfo: async (p) => { calls.push(`${name}:${p}`); return { js: { data: { 1: [{ name }] } } } },
  })
  it('refetches for longer windows, on refresh, and per portal', async () => {
    const dir = tmp(), calls = []
    const a = new GuideManager(client('a', calls), dir)
    await a.loadGuide(8); await a.loadGuide(24); await a.loadGuide(8)
    expect(calls).toEqual(['a:8', 'a:24'])
    await a.loadGuide(24, { refresh: true })
    expect(calls).toHaveLength(3)
    await new GuideManager(client('a', calls), dir).loadGuide(24) // from disk
    expect(calls).toHaveLength(3)
    const b = await new GuideManager(client('b', calls), dir).loadGuide(24)
    expect(b[1][0].name).toBe('b')
  })
})

describe('VodManager paging', () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, name: `E${i + 1}` }))
  const paged = { _stalkerCall: async ({ p }) => ({ js: { total_items: 30, max_page_items: 14, data: rows.slice((p - 1) * 14, p * 14) } }) }
  it('loads every episode and survives portals that ignore paging', async () => {
    expect(await new VodManager(paged).getEpisodes(1, 1)).toHaveLength(30)
    const stuck = { _stalkerCall: async () => ({ js: { total_items: 30, data: rows.slice(0, 14) } }) }
    expect(await new VodManager(stuck).getEpisodes(1, 1)).toHaveLength(14)
  })
  it('reports the last page it returned', async () => {
    expect((await new VodManager(paged).getItems({ categoryId: 1, page: 1 })).page).toBe(3)
  })
})

describe('saved tokens', () => {
  it('are never offered to a different portal', () => {
    const c = new CacheManager(tmp())
    c.save({ portal: 'http://a.example/c/', token: 'T' })
    expect(c.getToken('http://a.example/c/')).toBe('T')
    expect(c.getToken('http://b.example/c/')).toBeNull()
  })
})

describe('outbound guard', () => {
  it('classifies addresses', () => {
    for (const ip of ['127.0.0.1', '169.254.1.1', '0.0.0.0', '::1', '::ffff:127.0.0.1', 'fe80::1']) expect(outbound.classify(ip)).toBe('local')
    for (const ip of ['10.0.0.1', '192.168.1.1', '172.20.0.1', '::ffff:10.0.0.1', 'fd00::1']) expect(outbound.classify(ip)).toBe('lan')
    for (const ip of ['1.1.1.1', '2606:4700::1111']) expect(outbound.classify(ip)).toBe('public')
  })
  it('refuses private targets by address and by name, but allows the portal itself', async () => {
    const srv = http.createServer((_q, r) => r.end('ok')).listen(0, '127.0.0.1')
    await new Promise(r => srv.once('listening', r))
    const { port } = srv.address()
    const get = (u) => axios.get(u, { httpAgent: new outbound.GuardedHttpAgent(), proxy: false })
    await expect(get(`http://127.0.0.1:${port}/`)).rejects.toMatchObject({ code: 'EBLOCKED' })
    await expect(get(`http://localhost:${port}/`)).rejects.toMatchObject({ code: 'EBLOCKED' })
    await expect(outbound.assertAllowedUrl('http://[::1]/')).rejects.toMatchObject({ code: 'EBLOCKED' })
    await expect(outbound.assertAllowedUrl('file:///x')).rejects.toMatchObject({ code: 'EBLOCKED' })
    await outbound.setPortal(`http://127.0.0.1:${port}/c/`)
    expect((await get(`http://127.0.0.1:${port}/`)).data).toBe('ok')
    await expect(get('http://127.0.0.1:1/')).rejects.toMatchObject({ code: 'EBLOCKED' })
    srv.close()
  })
})

describe('small helpers', () => {
  it('keeps downloads inside approved folders', () => {
    const cfg = { dataDir: '/app/data', downloadDir: '/app/downloads' }
    const ok = (d) => downloadDir.isAllowedDownloadDir(d, cfg)
    expect([ok('/app/downloads'), ok('/app/downloads/films'), ok('/app/data/downloads')]).toEqual([true, true, true])
    expect([ok('/app/data'), ok('/app/downloads/../backend'), ok('/app/downloads-x'), ok('films')]).toEqual([false, false, false, false])
  })
  it('redacts credentials in logs', () => {
    const out = redact('GET http://h/x?mac=00%3A1A%3A79%3A11%3A22%3A33&token=SECRET {"play_token":"SECRET"} 00:1A:79:11:22:33 /proxy/hls?url=SECRET&sig=SECRET')
    expect(out).not.toMatch(/SECRET|22:33|22%3A33/)
    expect(redact('GET /api/epg?period=24')).toBe('GET /api/epg?period=24')
  })
  it('recognises images by content', () => {
    expect(LogoManager.sniffImage(Buffer.from('89504e470d0a', 'hex'))).toBe('.png')
    expect(LogoManager.sniffImage(Buffer.from('<?xml version="1.0"?><svg xmlns="x">'))).toBe('.svg')
    expect(LogoManager.sniffImage(Buffer.from('<html><svg></svg>'))).toBeNull()
  })
})
