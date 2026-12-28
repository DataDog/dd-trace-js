'use strict'

/* global cy, expect */

describe('shared page', { testIsolation: false }, () => {
  before(() => {
    cy.visit('/')
    return cy.window().then(win => {
      win.__coverage__ = {}
      for (const path of ['src/first.js', 'src/second.js']) {
        win.__coverage__[path] = {
          path,
          fnMap: {},
          f: {},
          branchMap: {},
          b: {},
          statementMap: {
            0: { start: { line: 2, column: 0 }, end: { line: 2, column: 8 } },
          },
          s: { 0: 0 },
        }
      }
    })
  })

  it('first only', () => {
    return cy.window().then(win => {
      win.__coverage__['src/first.js'].s[0]++
    })
  })

  it('second only', () => {
    return cy.window().then(win => {
      expect(win.__coverage__['src/first.js'].s[0]).to.equal(1)
      win.__coverage__['src/second.js'].s[0]++
    })
  })

  describe('with a collector', () => {
    beforeEach(() => {
      return cy.window().then(win => {
        win.__coverage__['src/second.js'].s[0] = 0
      })
    })

    it('hits the same statement after an in-place reset', () => {
      return cy.window().then(win => {
        win.__coverage__['src/second.js'].s[0]++
      })
    })
  })
})

describe('shared application window', () => {
  before(() => {
    cy.visit('/')
  })

  it('uses the page loaded by the suite', () => {
    cy.get('.hello-world').should('have.text', 'Hello World')
  })

  it('records hits during the RUM flush without navigating', () => {
    return cy.window().then(win => {
      win.DD_RUM.stopSession = () => {
        win.queueMicrotask(() => {
          win.__coverage__['src/utils.tsx'].s[4]++
        })
      }
    })
  })

  it('uses the new page after a reload', () => {
    cy.reload()
  })
})
