'use strict'

/** @type {(handle: object | undefined) => Record<string, unknown> | undefined} */
let resolve

class StoreHandle {
  #store
  noop

  /** @param {Record<string, unknown> | undefined} store */
  constructor (store) {
    this.#store = store
    this.noop = store?.noop
  }

  // A resource exposes the handle's constructor. Keep the reader off that constructor.
  static {
    /** @param {object | undefined} handle */
    resolve = handle => handle !== null && typeof handle === 'object' && #store in handle ? handle.#store : undefined
  }
}

module.exports = { StoreHandle, resolve }
