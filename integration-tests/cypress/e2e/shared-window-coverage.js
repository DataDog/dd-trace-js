'use strict'

/* global cy */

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
