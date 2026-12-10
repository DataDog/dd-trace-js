'use strict'

const { describe, it, beforeEach } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire')

require('../../setup/core')

describe('exporters/file', () => {
  let FileExporter
  let fs

  const config = { serviceIdentity: {}, tracing: {} }

  beforeEach(() => {
    fs = {
      writeFile: sinon.stub().yields(),
    }

    FileExporter = proxyquire('../../../src/profiling/exporters/file', {
      fs,
    }).FileExporter
  })

  it('should export to a file per profile type', async () => {
    const exporter = new FileExporter({ ...config, DD_PROFILING_PPROF_PREFIX: '' })
    const buffer = Buffer.from('profile')
    const profiles = {
      test: buffer,
    }
    await exporter.export({
      profiles,
      start: new Date('2023-02-10T21:02:05Z'),
      end: new Date('2023-02-10T21:03:05Z'),
    })

    sinon.assert.calledTwice(fs.writeFile)
    sinon.assert.calledWith(fs.writeFile, 'test_worker_0_20230210T210305Z.pprof', buffer)
  })

  it('should export the OTLP request of a cycle to a file', async () => {
    const exporter = new FileExporter({ ...config, DD_PROFILING_PPROF_PREFIX: 'myprefix_' })
    const otlp = Buffer.from('otlp')
    await exporter.export({
      profiles: {},
      otlp,
      start: new Date('2023-02-10T21:02:05Z'),
      end: new Date('2023-02-10T21:03:05Z'),
    })

    sinon.assert.calledTwice(fs.writeFile)
    sinon.assert.calledWith(fs.writeFile, 'myprefix_profiles_worker_0_20230210T210305Z.otlp.pb', otlp)
  })

  it('should export to a file per profile type with given prefix', async () => {
    const exporter = new FileExporter({ ...config, DD_PROFILING_PPROF_PREFIX: 'myprefix_' })
    const buffer = Buffer.from('profile')
    const profiles = {
      test: buffer,
    }
    await exporter.export({
      profiles,
      start: new Date('2023-02-10T21:02:05Z'),
      end: new Date('2023-02-10T21:03:05Z'),
    })

    sinon.assert.calledTwice(fs.writeFile)
    sinon.assert.calledWith(fs.writeFile, 'myprefix_test_worker_0_20230210T210305Z.pprof', buffer)
  })
})
