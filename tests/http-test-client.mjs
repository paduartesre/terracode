// Minimal HTTP test client built directly on node:http, replacing supertest.
//
// Supertest pulls in superagent and formidable (CVE-2026-142211 /
// CVE-2026-142184). Only a small slice of its surface is used by this suite:
// HTTP methods, query parameters, JSON request bodies, custom headers, and the
// status/headers/body/text response fields. This module implements exactly that
// slice so the vulnerable transitive dependencies can be dropped entirely.
//
// Semantics deliberately mirror supertest where the suite depends on them:
//   - `body` is the parsed JSON payload (or null when there is no body)
//   - `text` is the raw response body as a string
//   - `headers` are lower-cased, matching Node's IncomingMessage headers
//   - custom Host headers are sent verbatim over the wire, which the terminal
//     API's loopback guard depends on
//
// Unlike supertest the builder is not thenable: chaining must not perform I/O,
// so a request completes through `.end()`. Every failure mode rejects —
// connection errors, response-read errors and timeouts all fail the test.

import http from 'node:http'

const DEFAULT_TIMEOUT_MS = 30_000

// Servers started for a suite. Tracked so cleanup can close them and destroy
// lingering sockets; otherwise a leaked keep-alive socket keeps vitest alive.
const liveServers = new Set()

/** Starts an app on an ephemeral loopback port. Returns { server, url, port }. */
export function listenApp(app, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, host)
    const onError = err => {
      server.removeListener('listening', onListening)
      liveServers.delete(server)
      reject(err)
    }
    const onListening = () => {
      server.removeListener('error', onError)
      const { port } = server.address()
      liveServers.add(server)
      // A forgotten close must not keep the event loop alive.
      server.unref?.()
      resolve({ server, url: `http://${host}:${port}`, port })
    }
    server.once('error', onError)
    server.once('listening', onListening)
  })
}

/** Closes one tracked server and destroys any sockets still holding it open. */
export async function closeServer(server) {
  if (server === null || server === undefined) return
  liveServers.delete(server)
  // Node keeps the socket pool private; destroy what is reachable so a stalled
  // keep-alive connection cannot block shutdown.
  for (const socket of server._sockets ?? []) socket.destroy?.()
  await new Promise(resolve => {
    if (!server.listening) return resolve()
    server.close(() => resolve())
    server.closeIdleConnections?.()
  })
}

/** Closes every server started through listenApp. Safe to call repeatedly. */
export async function closeAllServers() {
  const pending = [...liveServers]
  liveServers.clear()
  await Promise.all(pending.map(server => closeServer(server)))
}

// Flat-object query serialization matching supertest/qs: arrays repeat the key,
// null/undefined become an empty value. Keys and values are percent-encoded so
// delimiters inside them stay data and never inject extra parameters.
function buildQuery(params) {
  if (!params || typeof params !== 'object') return ''
  const parts = []
  for (const [key, value] of Object.entries(params)) {
    const encodedKey = encodeURIComponent(key)
    if (Array.isArray(value)) {
      for (const item of value) {
        parts.push(item === null || item === undefined ? `${encodedKey}=` : `${encodedKey}=${encodeURIComponent(String(item))}`)
      }
    } else if (value === null || value === undefined) {
      parts.push(`${encodedKey}=`)
    } else {
      parts.push(`${encodedKey}=${encodeURIComponent(String(value))}`)
    }
  }
  return parts.length > 0 ? `?${parts.join('&')}` : ''
}

// An empty body parses to null (supertest behaviour). A non-JSON or malformed
// body is returned as the raw string rather than throwing, so assertions on
// error text keep working.
function parseBody(text, contentType) {
  if (text === '') return null
  const isJson = typeof contentType === 'string' && contentType.includes('application/json')
  if (!isJson) return text
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

class TestRequest {
  constructor(app, method, path) {
    this.app = app
    this.method = method.toUpperCase()
    this.path = path
    this.headers = {}
    this.queryParams = null
    this.payload = undefined
    this.timeoutMs = DEFAULT_TIMEOUT_MS
  }

  set(name, value) {
    // Node lower-cases incoming header names; storing them that way makes a
    // later .set() of the same header replace rather than duplicate it.
    this.headers[name.toLowerCase()] = String(value)
    return this
  }

  query(params) {
    this.queryParams = params
    return this
  }

  send(payload) {
    this.payload = payload
    return this
  }

  timeout(ms) {
    this.timeoutMs = ms
    return this
  }

  // Binds the app on an ephemeral loopback port, sends the request, and always
  // closes the server afterwards.
  async end() {
    const { server, port } = await listenApp(this.app)
    try {
      return await this._send(port)
    } finally {
      await closeServer(server)
    }
  }

  _send(port) {
    const target = `${this.path}${buildQuery(this.queryParams)}`

    // Explicit headers win over the defaults. Host is always set so a test can
    // present a loopback or foreign host and the server sees it verbatim.
    const headers = { ...this.headers }
    if (headers.host === undefined) headers.host = `127.0.0.1:${port}`

    let bodyBuffer
    if (this.payload !== undefined) {
      bodyBuffer = Buffer.from(JSON.stringify(this.payload), 'utf-8')
      // The server's express.json() only parses application/json, so default to
      // it unless the test chose a content type.
      if (headers['content-type'] === undefined) headers['content-type'] = 'application/json'
      headers['content-length'] = String(bodyBuffer.byteLength)
    }

    return new Promise((resolve, reject) => {
      let settled = false
      // The deadline starts before the request is sent, so a server that never
      // responds fails the test instead of hanging it forever.
      const timer = setTimeout(
        () => fail(new Error(`Request timed out after ${this.timeoutMs}ms: ${this.method} ${target}`)),
        this.timeoutMs,
      )

      const fail = err => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        req.destroy()
        // Connection and response-read failures must name the request so a
        // failing test points at the endpoint, not just at a socket error.
        reject(err.code === undefined || err.requested
          ? err
          : new Error(`Request failed (${err.code}): ${this.method} ${target}: ${err.message}`))
      }

      const req = http.request(
        { host: '127.0.0.1', port, method: this.method, path: target, headers },
        res => {
          const chunks = []
          res.on('data', chunk => chunks.push(chunk))
          res.on('error', fail)
          res.on('aborted', () => fail(new Error(`Response aborted before completion: ${this.method} ${target}`)))
          res.on('end', () => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            const raw = Buffer.concat(chunks).toString('utf-8')
            resolve({
              status: res.statusCode,
              headers: res.headers,
              text: raw,
              body: parseBody(raw, res.headers['content-type']),
            })
          })
        },
      )

      req.on('error', fail)
      if (bodyBuffer !== undefined) req.write(bodyBuffer)
      req.end()
    })
  }
}

const VERBS = ['get', 'post', 'put', 'delete', 'patch', 'options', 'head']

/**
 * Creates a supertest-compatible `request(app)` factory. Each verb returns a
 * chainable builder; `.end()` performs the request and resolves the response.
 */
export function createRequest() {
  return function request(target) {
    const builder = new TestRequest(target, 'get', '/')
    for (const verb of VERBS) {
      builder[verb] = path => new TestRequest(target, verb, path)
    }
    return builder
  }
}

export default createRequest()