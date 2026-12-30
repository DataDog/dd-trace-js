/* eslint-disable no-void, accessor-pairs -- Retain the compiled source collector fixture. */
// Source collector fixture from datadog-lambda-js e9cf0369, compiled without behavioral edits.
'use strict'
Object.defineProperty(exports, '__esModule', { value: true })
exports.clearTraceTree = exports.getTraceTree = exports.subscribeToDC = exports.RequireNode = void 0
const dc = require('dc-polyfill')
class RequireNode {
  constructor (id, filename, startTime) {
    this.id = id
    this.filename = filename
    this.startTime = startTime
    this.endTime = startTime
    this.children = []
  }

  set setEnd (endTime) {
    this.endTime = endTime
  }
}
exports.RequireNode = RequireNode
const moduleLoadStartChannel = dc.channel('dd-trace:moduleLoadStart')
const moduleLoadEndChannel = dc.channel('dd-trace:moduleLoadEnd')
let rootNodes = []
const requireStack = []
const pushNode = (data) => {
  const startTime = Date.now()
  const reqNode = new RequireNode(data.request, data.filename, startTime)
  const maybeParent = requireStack[requireStack.length - 1]
  if (maybeParent) {
    maybeParent.children.push(reqNode)
  }
  requireStack.push(reqNode)
}
const popNode = () => {
  const endTime = Date.now()
  const reqNode = requireStack.pop()
  if (reqNode) {
    reqNode.endTime = endTime
  }
  if (requireStack.length <= 0 && reqNode) {
    rootNodes.push(reqNode)
  }
}
const subscribeToDC = () => {
  moduleLoadStartChannel.subscribe(pushNode)
  moduleLoadEndChannel.subscribe(popNode)
}
exports.subscribeToDC = subscribeToDC
const getTraceTree = () => {
  return rootNodes
}
exports.getTraceTree = getTraceTree
const clearTraceTree = () => {
  rootNodes = []
}
exports.clearTraceTree = clearTraceTree
