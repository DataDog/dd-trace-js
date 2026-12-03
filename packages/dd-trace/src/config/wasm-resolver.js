'use strict'

const { closeSync, fstatSync, openSync, readFileSync } = require('node:fs')

const descriptorSize = 8

/** @type {object | undefined} */
let compiled

/**
 * @typedef {{
 *   memory: { buffer: ArrayBuffer },
 *   config_v1_alloc: (length: number) => number,
 *   config_v1_resolve: (input: number, length: number, descriptor: number) => number,
 *   config_v2_run: (input: number, length: number, descriptor: number) => number,
 *   config_v1_free: (pointer: number) => number,
 * }} ResolverExports
 * @typedef {(pointer: number, length: number, maximum: number) => number} HostImport
 * @typedef {{ datadog: Record<string, HostImport> }} ResolverImports
 * @typedef {{ exports: ResolverExports }} ResolverInstance
 * @typedef {new (source: Buffer) => object} ModuleConstructor
 * @typedef {new (compiledModule: object, imports: ResolverImports) => ResolverInstance} InstanceConstructor
 * @typedef {{ Module: ModuleConstructor, Instance: InstanceConstructor }} WasmRuntime
 * @typedef {(effect: Buffer) => Buffer | undefined} HostCallback
 * @typedef {{ host?: HostCallback, file?: Buffer, failure?: { error: unknown } }} HostFrame
 */

const { WebAssembly } = /** @type {typeof globalThis & { WebAssembly: WasmRuntime }} */ (globalThis)

class WasmConfigResolver {
  /** @type {ResolverExports} */
  #exports
  /** @type {HostFrame | undefined} */
  #frame

  constructor () {
    compiled ??= new WebAssembly.Module(Buffer.from(require('./config-core-wasm.json').module, 'base64'))
    const instance = new WebAssembly.Instance(compiled, {
      datadog: {
        read_file: (pointer, length, maximum) => this.#readFile(pointer, length, maximum),
        copy_file: (pointer, length) => this.#copyFile(pointer, length),
        resolve_host: (pointer, length) => this.#resolveHost(pointer, length),
        random_fill: (pointer, length) => {
          require('node:crypto').randomFillSync(this.#view(pointer, length))
          return 0
        },
      },
    })
    this.#exports = instance.exports
  }

  /**
   * @param {Buffer} request
   * @param {HostCallback} [host]
   */
  request (request, host) {
    const wasm = this.#exports
    let input, descriptor, output
    const previous = this.#frame
    /** @type {HostFrame} */
    const frame = { host }
    this.#frame = frame
    try {
      input = this.#allocate(request.length)
      descriptor = this.#allocate(descriptorSize)
      this.#view(input, request.length).set(request)
      const resolve = host === undefined ? wasm.config_v1_resolve : wasm.config_v2_run
      const status = resolve(input, request.length, descriptor)
      if (status !== 0) {
        throw new Error(`WebAssembly config resolver returned status ${status}`)
      }
      const reply = new DataView(wasm.memory.buffer, descriptor, descriptorSize)
      output = reply.getUint32(0, true)
      if (frame.failure) throw frame.failure.error
      return Buffer.from(this.#view(output, reply.getUint32(4, true)))
    } finally {
      this.#frame = previous
      if (output) wasm.config_v1_free(output)
      if (descriptor) wasm.config_v1_free(descriptor)
      if (input) wasm.config_v1_free(input)
    }
  }

  /**
   * @param {number} pointer
   * @param {number} length
   */
  #resolveHost (pointer, length) {
    const frame = /** @type {HostFrame & { host: HostCallback }} */ (this.#frame)
    try {
      const reply = frame.host(Buffer.from(this.#view(pointer, length)))
      if (reply === undefined) return 0
      if (!Buffer.isBuffer(reply) || !(reply.buffer instanceof ArrayBuffer)) {
        throw new TypeError('Expected an unshared configuration callback Buffer')
      }
      if (reply.length === 0) return 0
      const response = this.#allocate(reply.length)
      this.#view(response, reply.length).set(reply)
      return response
    } catch (error) {
      frame.failure = { error }
      return 0
    }
  }

  /** @param {number} length */
  #allocate (length) {
    const pointer = this.#exports.config_v1_alloc(length) >>> 0
    if (!pointer) throw new Error('Cannot allocate a config resolver buffer')
    return pointer
  }

  /**
   * @param {number} pointer
   * @param {number} length
   */
  #view (pointer, length) {
    return new Uint8Array(this.#exports.memory.buffer, pointer >>> 0, length >>> 0)
  }

  /**
   * @param {number} pointer
   * @param {number} length
   * @param {number} maximum
   */
  #readFile (pointer, length, maximum) {
    const frame = /** @type {HostFrame} */ (this.#frame)
    const bytes = this.#view(pointer, length)
    const path = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString()
    try {
      // Use Node for the file read even when the resolver runs in WebAssembly.
      const descriptor = openSync(path, 'r')
      try {
        if (fstatSync(descriptor).size > maximum) {
          return -4
        }
        const file = readFileSync(descriptor)
        if (file.length > maximum) {
          return -4
        }
        frame.file = file
        return file.length
      } finally {
        closeSync(descriptor)
      }
    } catch (error) {
      if (error.code === 'ENOENT') return -1
      return error.code === 'EACCES' || error.code === 'ERR_ACCESS_DENIED' ? -2 : -3
    }
  }

  /**
   * @param {number} pointer
   * @param {number} length
   */
  #copyFile (pointer, length) {
    const frame = /** @type {HostFrame} */ (this.#frame)
    const file = frame.file
    frame.file = undefined
    if (file?.length !== length) {
      return -1
    }
    this.#view(pointer, length).set(file)
    return 0
  }
}

module.exports = WasmConfigResolver
