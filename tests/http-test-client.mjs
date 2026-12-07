// Minimal HTTP test client built on node:http, replacing supertest (which pulls
// in superagent/formidable: CVE-2026-142211 / CVE-2026-142184).
//
// Execution semantics mirror supertest so existing suites work unchanged:
// builders are inert until awaited, .then()/.catch()/.finally(), or .end();
// the first trigger executes the request exactly once and caches the promise.
// Targets may be an application object (bound to an ephemeral loopback port by
// this helper) or an http(s) URL string (sent to the existing server).
// Custom Host/Origin headers are forwarded verbatim; response fields are
// status, lower-cased headers, raw text, and a supertest-compatible body.

import http from 'node:http'
import https from 'node:https'

const DEFAULT_TIMEOUT_MS = 30_000

const liveServers = new Set()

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
      server.unref?.()
      resolve({ server, url: `http://${host}:${port}`, port })
    }
    server.once('error', onError)
    server.once('listening', onListening)
  })
}

export async function closeServer(server) {
  if (server === null || server === undefined) return
  liveServers.delete(server)
  for (const socket of server._sockets ?? []) socket.destroy?.()
  await new Promise(resolve => {
    if (!server.listening) return resolve()
    server.close(() => resolve())
    server.closeIdleConnections?.()
  })
}

export async function closeAllServers() {
  const pending = [...liveServers]
  liveServers.clear()
  await Promise.all(pending.map(server => closeServer(server)))
}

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

// Matches superagent: body is the parsed JSON payload for application/json
// responses, and an empty object otherwise (empty or non-JSON bodies).
function parseBody(text, contentType) {
  if (text === '') return {}
  const isJson = typeof contentType === 'string' && contentType.includes('application/json')
  if (!isJson) return {}
  try {
    return JSON.parse(text)
  } catch {
    return {}
  }
}

function resolveTarget(target) {
  if (typeof target === 'string' && /^https?:\/\//i.test(target)) {
    const url = new URL(target)
    const isHttps = url.protocol === 'https:'
    const port = Number(url.port) || (isHttps ? 443 : 80)
    const prefix = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : ''
    return { kind: 'url', host: url.hostname, port, isHttps, prefix }
  }
  return { kind: 'app', app: target }
}

class TestRequest {
  constructor(target, method, path) {
    this.target = target
    this.method = method.toUpperCase()
    this.path = path
    this.headers = {}
    this.queryParams = null
    this.payload = undefined
    this.timeoutMs = DEFAULT_TIMEOUT_MS
    this._promise = null
  }

  set(name, value) {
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

  end() {
    if (this._promise === null) this._promise = this._execute()
    return this._promise
  }

  then(resolve, reject) {
    return this.end().then(resolve, reject)
  }

  catch(onRejected) {
    return this.end().catch(onRejected)
  }

  finally(onFinally) {
    return this.end().finally(onFinally)
  }

  async _execute() {
    const target = resolveTarget(this.target)
    if (target.kind === 'url') return this._send(target)
    const { server, port } = await listenApp(target.app)
    try {
      return await this._send({ kind: 'app', host: '127.0.0.1', port })
    } finally {
      await closeServer(server)
    }
  }

  _send(target) {
    const query = buildQuery(this.queryParams)
    const path = `${target.prefix ?? ''}${this.path}${query}`

    // Explicit headers win; Host defaults to the connection target so custom
    // Host values from security tests reach the server unchanged.
    const headers = { ...this.headers }
    if (headers.host === undefined) {
      headers.host = target.port === 80 || target.port === 443 ? target.host : `${target.host}:${target.port}`
    }

    let bodyBuffer
    if (this.payload !== undefined) {
      bodyBuffer = Buffer.from(JSON.stringify(this.payload), 'utf-8')
      if (headers['content-type'] === undefined) headers['content-type'] = 'application/json'
      headers['content-length'] = String(bodyBuffer.byteLength)
    }

    const transport = target.isHttps ? https : http

    return new Promise((resolve, reject) => {
      let settled = false
      let req

      const fail = err => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        req?.destroy()
        reject(err.code === undefined || err.requested
          ? err
          : new Error(`Request failed (${err.code}): ${this.method} ${path}: ${err.message}`))
      }

      const timer = setTimeout(
        () => fail(new Error(`Request timed out after ${this.timeoutMs}ms: ${this.method} ${path}`)),
        this.timeoutMs,
      )

      req = transport.request(
        { host: target.host, port: target.port, method: this.method, path, headers },
        res => {
          const chunks = []
          res.on('data', chunk => chunks.push(chunk))
          res.on('error', fail)
          res.on('close', () => {
            if (!settled) fail(new Error(`Response terminated prematurely: ${this.method} ${path}`))
          })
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

export function createRequest() {
  return function request(target) {
    const builder = new TestRequest(target, 'get', '/')
    for (const verb of VERBS) {
      builder[verb] = path => {
        const next = new TestRequest(target, verb, path)
        next.headers = { ...builder.headers }
        next.queryParams = builder.queryParams
        next.payload = builder.payload
        next.timeoutMs = builder.timeoutMs
        return next
      }
    }
    return builder
  }
}

export default createRequest()