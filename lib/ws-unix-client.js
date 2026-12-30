/**
 * Minimal dependency-free RFC 6455 WebSocket client over a Unix domain socket.
 *
 * Codex's local app-server daemon listens on a Unix socket that speaks
 * WebSocket (not raw JSONL): ~/.codex/app-server-control/app-server-control.sock.
 * Pulling in the `ws` package is unnecessary for the tiny subset this plugin
 * needs (one client, text messages, ping/pong, close). This module implements
 * just that subset with node:net and node:crypto.
 *
 * It intentionally has no DSH or third-party imports so the CodexSessionManager
 * stays unit-testable and standalone.
 */

import net from 'node:net'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const DEFAULT_MAX_MESSAGE_BYTES = 32 * 1024 * 1024

function failError(message, code = 'ws_error') {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * Convert a WebSocket close payload to a numeric close code.
 * @param {Buffer} payload
 */
function closeCodeOf(payload) {
  if (payload.length >= 2) {
    try { return payload.readUInt16BE(0) } catch { /* ignore */ }
  }
  return 1000
}

export class WsUnixClient extends EventEmitter {
  /**
   * @param {string} socketPath absolute path to the Unix socket
   * @param {{path?: string, host?: string, connectTimeoutMs?: number, maxMessageBytes?: number}} [options]
   */
  constructor(socketPath, options = {}) {
    super()
    this.socketPath = socketPath
    this.requestPath = typeof options.path === 'string' && options.path ? options.path : '/'
    this.host = typeof options.host === 'string' && options.host ? options.host : 'localhost'
    this.connectTimeoutMs = Number.isFinite(options.connectTimeoutMs) ? options.connectTimeoutMs : 5000
    this.maxMessageBytes = Number.isFinite(options.maxMessageBytes) ? options.maxMessageBytes : DEFAULT_MAX_MESSAGE_BYTES

    this._socket = null
    this._connectPromise = null
    this._buffer = Buffer.alloc(0)
    this._upgraded = false
    this._closed = false
    this._closeEmitted = false
    this._closeSent = false
    this._fragments = []
    this._fragmentBytes = 0
    this._closePromise = null
  }

  get connected() {
    return this._upgraded && !this._closed && this._socket !== null
  }

  /**
   * Open the TCP/Unix socket and complete the WebSocket upgrade handshake.
   * @returns {Promise<void>}
   */
  connect() {
    if (this._upgraded && !this._closed) return Promise.resolve()
    if (this._connectPromise) return this._connectPromise
    this._connectPromise = new Promise((resolve, reject) => {
      let settled = false
      let timer = null
      const fail = (error) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        this._destroySocket()
        reject(error)
      }
      const succeed = () => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        resolve()
      }
      const socket = net.createConnection({ path: this.socketPath })
      this._socket = socket
      timer = setTimeout(() => {
        fail(failError(`WebSocket connect timed out after ${this.connectTimeoutMs}ms`, 'timeout'))
      }, Math.max(100, this.connectTimeoutMs))
      if (typeof timer.unref === 'function') timer.unref()

      let handshakeText = ''
      const key = crypto.randomBytes(16).toString('base64')
      const expectedAccept = crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64')

      const onHandshakeData = (chunk) => {
        handshakeText += chunk.toString('latin1')
        const marker = handshakeText.indexOf('\r\n\r\n')
        if (marker < 0) {
          if (handshakeText.length > 64 * 1024) fail(failError('WebSocket handshake response too large'))
          return
        }
        const head = handshakeText.slice(0, marker)
        const rest = Buffer.from(handshakeText.slice(marker + 4), 'latin1')
        handshakeText = ''
        socket.removeListener('data', onHandshakeData)
        const lines = head.split('\r\n')
        const statusLine = lines.shift() || ''
        const match = /^HTTP\/\d\.\d\s+(\d{3})/.exec(statusLine)
        if (!match || match[1] !== '101') {
          fail(failError(`WebSocket upgrade failed: ${statusLine.slice(0, 120)}`, 'ws_handshake'))
          return
        }
        const headers = {}
        for (const line of lines) {
          const idx = line.indexOf(':')
          if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim()
        }
        if (String(headers.upgrade || '').toLowerCase() !== 'websocket') {
          fail(failError('WebSocket upgrade failed: missing upgrade header', 'ws_handshake'))
          return
        }
        if (headers['sec-websocket-accept'] !== expectedAccept) {
          fail(failError('WebSocket upgrade failed: bad accept key', 'ws_handshake'))
          return
        }
        const proto = headers['sec-websocket-protocol']
        this._upgraded = true
        this._closed = false
        if (proto) this.protocol = proto.split(',')[0].trim()
        socket.on('data', (data) => this._onData(data))
        succeed()
        if (rest.length > 0) this._onData(rest)
      }

      socket.on('connect', () => {
        const request = [
          `GET ${this.requestPath} HTTP/1.1`,
          `Host: ${this.host}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n')
        try {
          socket.write(request)
        } catch (error) {
          fail(failError(`WebSocket handshake write failed: ${error.message}`, 'ws_handshake'))
        }
      })
      socket.setNoDelay(true)
      socket.on('data', onHandshakeData)
      socket.on('error', (error) => {
        if (!settled) {
          fail(error instanceof Error ? error : failError(String(error)))
          return
        }
        if (this.listenerCount('error') > 0) this.emit('error', error)
      })
      socket.on('close', () => {
        const wasUpgraded = this._upgraded
        this._closed = true
        if (!settled && !wasUpgraded) {
          fail(failError('WebSocket socket closed during handshake', 'ws_handshake'))
          return
        }
        this._emitClose()
      })
    })
    return this._connectPromise
  }

  _destroySocket() {
    const socket = this._socket
    this._socket = null
    if (!socket) return
    try { socket.removeAllListeners('data') } catch { /* ignore */ }
    try { socket.destroy() } catch { /* ignore */ }
  }

  _emitClose() {
    if (this._closeEmitted) return
    this._closeEmitted = true
    this._upgraded = false
    this._closed = true
    this.emit('close')
  }

  _onData(chunk) {
    if (this._closed) return
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    this._buffer = this._buffer.length === 0 ? data : Buffer.concat([this._buffer, data])
    this._drainFrames()
  }

  _drainFrames() {
    while (!this._closed) {
      const buffer = this._buffer
      if (buffer.length < 2) return
      const b0 = buffer[0]
      const b1 = buffer[1]
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let length = b1 & 0x7f
      let offset = 2
      if (length === 126) {
        if (buffer.length < 4) return
        length = buffer.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (buffer.length < 10) return
        const big = buffer.readBigUInt64BE(2)
        if (big > BigInt(this.maxMessageBytes)) {
          this._failProtocol('WebSocket frame too large')
          return
        }
        length = Number(big)
        offset = 10
      }
      let maskKey = null
      if (masked) {
        if (buffer.length < offset + 4) return
        maskKey = buffer.subarray(offset, offset + 4)
        offset += 4
      }
      if (length > this.maxMessageBytes) {
        this._failProtocol('WebSocket frame too large')
        return
      }
      if (buffer.length < offset + length) return
      let payload = buffer.subarray(offset, offset + length)
      if (masked && maskKey) {
        const unmasked = Buffer.allocUnsafe(length)
        for (let i = 0; i < length; i += 1) unmasked[i] = payload[i] ^ maskKey[i % 4]
        payload = unmasked
      }
      this._buffer = buffer.subarray(offset + length)

      if (opcode === 0x8) { // close
        this._handleCloseFrame(payload)
        return
      }
      if (opcode === 0x9) { // ping
        this._sendFrame(0xa, payload)
        continue
      }
      if (opcode === 0xa) { // pong
        continue
      }
      if (opcode === 0x1 || opcode === 0x2) { // text / binary
        if (this._fragments.length > 0) {
          this._failProtocol('Unexpected new data frame during fragmented message')
          return
        }
        if (fin) {
          this._deliverMessage(payload)
        } else {
          this._fragments = [payload]
          this._fragmentBytes = payload.length
        }
        continue
      }
      if (opcode === 0x0) { // continuation
        if (this._fragments.length === 0) {
          this._failProtocol('Unexpected continuation frame')
          return
        }
        this._fragmentBytes += payload.length
        if (this._fragmentBytes > this.maxMessageBytes) {
          this._failProtocol('WebSocket message too large')
          return
        }
        this._fragments.push(payload)
        if (fin) {
          const joined = Buffer.concat(this._fragments)
          this._fragments = []
          this._fragmentBytes = 0
          this._deliverMessage(joined)
        }
        continue
      }
      this._failProtocol(`Unsupported WebSocket opcode ${opcode}`)
      return
    }
  }

  _deliverMessage(payload) {
    let text
    try { text = payload.toString('utf8') } catch { text = '' }
    if (text.length > 0) this.emit('message', text)
  }

  _handleCloseFrame(payload) {
    const code = closeCodeOf(payload)
    if (!this._closeSent) {
      this._closeSent = true
      try { this._sendFrame(0x8, payload.subarray(0, 2)) } catch { /* ignore */ }
    }
    this._destroySocket()
    this._closed = true
    this._emitClose()
    this.emit('close-code', code)
  }

  _failProtocol(message) {
    if (this.listenerCount('error') > 0) this.emit('error', failError(message, 'ws_protocol'))
    this._destroySocket()
    this._closed = true
    this._emitClose()
  }

  _sendFrame(opcode, payload) {
    const socket = this._socket
    if (!socket || socket.destroyed) throw failError('WebSocket is not connected', 'not_ready')
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8')
    const length = data.length
    const mask = crypto.randomBytes(4)
    let header
    if (length < 126) {
      header = Buffer.from([0x80 | opcode, 0x80 | length])
    } else if (length <= 0xffff) {
      header = Buffer.allocUnsafe(4)
      header[0] = 0x80 | opcode
      header[1] = 0x80 | 126
      header.writeUInt16BE(length, 2)
    } else {
      header = Buffer.allocUnsafe(10)
      header[0] = 0x80 | opcode
      header[1] = 0x80 | 127
      header.writeBigUInt64BE(BigInt(length), 2)
    }
    const masked = Buffer.allocUnsafe(length)
    for (let i = 0; i < length; i += 1) masked[i] = data[i] ^ mask[i % 4]
    socket.write(Buffer.concat([header, mask, masked]))
  }

  /**
   * Send one text message. The Codex app-server JSON-RPC framing accepts a
   * trailing newline (JSONL) both over stdio and on the daemon WebSocket.
   * @param {string} text
   */
  sendText(text) {
    if (!this.connected) throw failError('WebSocket is not connected', 'not_ready')
    if (this._closeSent) throw failError('WebSocket is closing', 'not_ready')
    this._sendFrame(0x1, Buffer.from(String(text), 'utf8'))
  }

  /**
   * Close the WebSocket and destroy the socket. Resolves once the socket is
   * closed (bounded by a short grace timer).
   * @returns {Promise<void>}
   */
  close() {
    if (this._closePromise) return this._closePromise
    this._closePromise = new Promise((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        this._destroySocket()
        this._closed = true
        this._emitClose()
        finish()
      }, 400)
      if (typeof timer.unref === 'function') timer.unref()
      if (!this._socket || this._socket.destroyed) {
        this._closed = true
        this._emitClose()
        finish()
        return
      }
      if (!this._closeSent && this._upgraded) {
        this._closeSent = true
        try { this._sendFrame(0x8, Buffer.from([0x03, 0xe8])) } catch { /* ignore */ }
      } else {
        // Not upgraded yet: destroy directly.
        this._destroySocket()
        this._closed = true
        this._emitClose()
        finish()
        return
      }
      const onClose = () => finish()
      this.once('close', onClose)
      try { this._socket.end() } catch { /* ignore */ }
      setTimeout(() => {
        if (!done) {
          this._destroySocket()
          this._closed = true
          this._emitClose()
          finish()
        }
      }, 300).unref?.()
    })
    return this._closePromise
  }

  /**
   * Immediately destroy the underlying socket (used by dispose). Emits close.
   */
  destroy() {
    this._destroySocket()
    this._closed = true
    this._emitClose()
  }
}

export default WsUnixClient
