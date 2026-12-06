import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import net from 'node:net'
import request, { listenApp, closeServer, closeAllServers } from './http-test-client.mjs'

function echoHandler(req, res) {
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf-8')
    let parsedBody = null
    try { parsedBody = raw === '' ? null : JSON.parse(raw) } catch { parsedBody = raw }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      method: req.method,
      url: req.url,
      host: req.headers.host ?? null,
      origin: req.headers.origin ?? null,
      contentType: req.headers['content-type'] ?? null,
      body: parsedBody,
      params: [...new URL(req.url, 'http://x').searchParams],
    }))
  })
}

describe('http-test-client', () => {
  let echoApp = null
  let echoServer = null
  let echoPort = null

  beforeAll(async () => {
    echoApp = http.createServer(echoHandler)
    await new Promise(resolve => { echoServer = echoApp.listen(0, '127.0.0.1', resolve) })
    echoPort = echoServer.address().port
  })

  afterAll(async () => {
    if (echoServer !== null) await new Promise(resolve => echoServer.close(resolve))
    await closeAllServers()
  })

  describe('target types', () => {
    it('sends to an application object via ephemeral loopback listener', async () => {
      const app = http.createServer((req, res) => { res.writeHead(200); res.end('pong') })
      const res = await request(app).get('/ping').end()
      expect(res.status).toBe(200)
      expect(res.text).toBe('pong')
    })

    it('sends to an http URL string target', async () => {
      const res = await request(`http://127.0.0.1:${echoPort}`).get('/url-target').end()
      expect(res.status).toBe(200)
      expect(res.body.url).toBe('/url-target')
    })

    it('only closes servers created by the helper, not URL targets', async () => {
      const before = echoServer.listening
      await request(`http://127.0.0.1:${echoPort}`).get('/still-alive').end()
      expect(echoServer.listening).toBe(before)
    })
  })

  describe('custom headers', () => {
    it('forwards custom Host header verbatim', async () => {
      const res = await request(`http://127.0.0.1:${echoPort}`).get('/host-test').set('Host', 'localhost:3001').end()
      expect(res.body.host).toBe('localhost:3001')
    })

    it('forwards custom Origin header verbatim', async () => {
      const res = await request(`http://127.0.0.1:${echoPort}`).get('/origin-test').set('Origin', 'http://evil.example').end()
      expect(res.body.origin).toBe('http://evil.example')
    })

    it('defaults Host to connection target when not set', async () => {
      const res = await request(`http://127.0.0.1:${echoPort}`).get('/default-host').end()
      expect(res.body.host).toMatch(/^127\.0\.0\.1:\d+$/)
    })
  })

  describe('query encoding', () => {
    it('percent-encodes special characters in query params', async () => {
      const res = await request(`http://127.0.0.1:${echoPort}`)
        .get('/query-test')
        .query({ q: 'a&b=c d', path: '../../etc/passwd', uni: 'héllo wörld' })
        .end()
      const params = Object.fromEntries(res.body.params)
      expect(params.q).toBe('a&b=c d')
      expect(params.path).toBe('../../etc/passwd')
      expect(params.uni).toBe('héllo wörld')
    })

    it('repeats array keys in query string', async () => {
      const res = await request(`http://127.0.0.1:${echoPort}`)
        .get('/array-query')
        .query({ tag: ['x y', 'z&w'] })
        .end()
      const tags = res.body.params.filter(([k]) => k === 'tag').map(([, v]) => v)
      expect(tags).toEqual(['x y', 'z&w'])
    })
  })

  describe('JSON request bodies', () => {
    it('sends JSON payload with default application/json content-type', async () => {
      const res = await request(`http://127.0.0.1:${echoPort}`)
        .post('/json-body')
        .send({ hello: 'world', n: 42 })
        .end()
      expect(res.body.contentType).toBe('application/json')
      expect(res.body.body).toEqual({ hello: 'world', n: 42 })
    })

    it('preserves explicit content-type when set', async () => {
      const res = await request(`http://127.0.0.1:${echoPort}`)
        .post('/custom-ct')
        .set('Content-Type', 'application/vnd.api+json')
        .send({ x: 1 })
        .end()
      expect(res.body.contentType).toBe('application/vnd.api+json')
    })
  })

  describe('response handling', () => {
    it('parses JSON response body and exposes raw text', async () => {
      const app = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      })
      const res = await request(app).get('/json').end()
      expect(res.body).toEqual({ ok: true })
      expect(res.text).toBe('{"ok":true}')
      expect(res.headers['content-type']).toContain('application/json')
    })

    it('returns empty object body for 204 no-content', async () => {
      const app = http.createServer((req, res) => { res.writeHead(204); res.end() })
      const res = await request(app).get('/no-content').end()
      expect(res.status).toBe(204)
      expect(res.text).toBe('')
      expect(res.body).toEqual({})
    })

    it('returns empty object body for non-JSON text response', async () => {
      const app = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('plain text')
      })
      const res = await request(app).get('/text').end()
      expect(res.text).toBe('plain text')
      expect(res.body).toEqual({})
    })

    it('exposes lower-cased response header keys', async () => {
      const app = http.createServer((req, res) => {
        res.writeHead(200, { 'X-Custom-Header': 'value' })
        res.end()
      })
      const res = await request(app).get('/headers').end()
      expect(res.headers['x-custom-header']).toBe('value')
    })
  })

  describe('execution semantics', () => {
    it('executes request exactly once when builder is awaited multiple times', async () => {
      let count = 0
      const app = http.createServer((req, res) => {
        count++
        res.writeHead(200); res.end()
      })
      const builder = request(app).get('/once')
      await builder
      await builder
      await builder.end()
      expect(count).toBe(1)
    })

    it('keeps wrappers chainable until caller finishes configuring', async () => {
      const withHost = r => r.set('Host', 'wrapped.example')
      const res = await withHost(request(`http://127.0.0.1:${echoPort}`)).get('/wrapper').end()
      expect(res.body.host).toBe('wrapped.example')
    })

    it('supports Promise.all concurrency with multiple builders', async () => {
      let count = 0
      const app = http.createServer((req, res) => {
        count++
        setTimeout(() => { res.writeHead(200); res.end(JSON.stringify({ id: count })) }, 10)
      })
      const results = await Promise.all([
        request(app).get('/concurrent-1').end(),
        request(app).get('/concurrent-2').end(),
      ])
      expect(count).toBe(2)
      expect(results).toHaveLength(2)
    })

    it('supports .then() chains on builders', async () => {
      const res = await request(`http://127.0.0.1:${echoPort}`)
        .get('/then-chain')
        .then(r => r)
      expect(res.status).toBe(200)
    })
  })

  describe('failure modes', () => {
    it('rejects on connection failure with descriptive error', async () => {
      const app = http.createServer((req, res) => res.end())
      const { server, port } = await listenApp(app)
      await closeServer(server)
      await expect(request(`http://127.0.0.1:${port}`).get('/dead').end()).rejects.toThrow(/ECONNREFUSED|Request failed/)
    })

    it('rejects on timeout with descriptive error', async () => {
      const app = http.createServer(() => {})
      await expect(
        request(app).get('/slow').timeout(100).end()
      ).rejects.toThrow(/timed out after 100ms/)
    })

    it('rejects on premature response termination', async () => {
      const app = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '50' })
        res.write('partial')
        setTimeout(() => res.socket?.destroy(), 20)
      })
      await expect(request(app).get('/premature').end()).rejects.toThrow(/terminated prematurely|ECONNRESET/)
    })

    it('propagates failures through await and .catch()', async () => {
      const app = http.createServer(() => {})
      const builder = request(app).get('/fail').timeout(50)
      await expect(builder.end()).rejects.toThrow()
      await expect(builder.catch(e => e)).resolves.toBeInstanceOf(Error)
    })
  })

  describe('cleanup', () => {
    it('releases sockets and listeners after closeServer', async () => {
      const app = http.createServer((req, res) => res.end())
      const { server, port } = await listenApp(app)
      await request(`http://127.0.0.1:${port}`).get('/before-close').end()
      await closeServer(server)
      expect(server.listening).toBe(false)
      await new Promise(resolve => {
        const sock = net.connect(port, '127.0.0.1')
        sock.on('connect', () => { sock.destroy(); resolve() })
        sock.on('error', resolve)
      })
    })

    it('closeAllServers is safe to call repeatedly', async () => {
      await closeAllServers()
      await closeAllServers()
    })
  })
})