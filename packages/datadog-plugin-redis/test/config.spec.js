'use strict'

const assert = require('node:assert/strict')

const { describe, it } = require('mocha')

const tracer = require('../../dd-trace')
const Config = require('../../dd-trace/src/config')
const RedisPlugin = require('../src')

describe('Redis command filters', () => {
  it('should block only commands that match a string or sticky regex in a blocklist array', () => {
    const plugin = new RedisPlugin(tracer, new Config())
    plugin.configure({ blocklist: ['get', /set/iy] })

    assert.strictEqual(plugin.config.filter('GET'), false)
    assert.strictEqual(plugin.config.filter('SET'), false)
    assert.strictEqual(plugin.config.filter('SET'), false)
    assert.strictEqual(plugin.config.filter('PING'), true)
  })

  it('should match command strings, stateless regexes, and functions in the same blocklist', () => {
    const plugin = new RedisPlugin(tracer, new Config())
    plugin.configure({ blocklist: ['gEt', /^SET/, command => command === 'EXPIRE'] })

    assert.strictEqual(plugin.config.filter('GET'), false)
    assert.strictEqual(plugin.config.filter('SET'), false)
    assert.strictEqual(plugin.config.filter('EXPIRE'), false)
    assert.strictEqual(plugin.config.filter('PING'), true)
  })

  it('should normalize a single command string', () => {
    const plugin = new RedisPlugin(tracer, new Config())
    plugin.configure({ blocklist: 'get' })

    assert.strictEqual(plugin.config.filter('GET'), false)
    assert.strictEqual(plugin.config.filter('SET'), true)
  })
})
