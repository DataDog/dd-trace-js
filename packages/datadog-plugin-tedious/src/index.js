'use strict'

const { CLIENT_PORT_KEY } = require('../../dd-trace/src/constants')
const DatabasePlugin = require('../../dd-trace/src/plugins/database')

class TediousPlugin extends DatabasePlugin {
  static id = 'tedious'
  static operation = 'request' // TODO: change to match other database plugins
  static system = 'mssql'
  static prefix = 'tracing:orchestrion:tedious:request'

  bindStart (ctx) {
    const [request, , payload] = ctx.arguments
    const connectionConfig = ctx.self.config
    const parameters = payload?.parameters ?? payload?.request?.parameters
    const procedure = payload?.procedure
    const sqlParameter = procedure === 10 || procedure === 'sp_executesql'
      ? 'statement'
      : procedure === 11 || procedure === 'sp_prepare' ? 'stmt' : undefined
    const index = sqlParameter ? parameters?.findIndex(parameter => parameter.name === sqlParameter) : -1
    const parameter = parameters?.[index]
    const statement = parameter?.data ? parameter.data.value : parameter?.value
    const sql = typeof payload?.sqlText === 'string' ? payload.sqlText : statement
    // Before 11.0.10, native preparation replaces the Request's SQL with the system procedure name.
    const preparedSql = request.handle !== undefined &&
      (procedure === 'sp_execute' || procedure === 'sp_unprepare')
      ? request.parametersByName.stmt?.value
      : request.sqlTextOrProcedure
    const queryOrProcedure = typeof sql === 'string' ? sql : preparedSql ?? request.sqlTextOrProcedure
    const service = this.serviceName({ pluginConfig: this.config, system: this.system })
    const span = this.startSpan(this.operationName(), {
      service,
      resource: queryOrProcedure,
      type: 'sql',
      kind: 'client',
      meta: {
        'db.type': 'mssql',
        component: 'tedious',
        'out.host': connectionConfig.server,
        [CLIENT_PORT_KEY]: connectionConfig.options.port,
        'db.user': connectionConfig.userName || connectionConfig.authentication.options.userName,
        'db.name': connectionConfig.options.database,
        'db.instance': connectionConfig.options.instanceName,
      },
    }, ctx)

    // SQL Server includes comments when caching queries
    // For that reason we allow service mode but not full mode
    if (typeof sql === 'string') {
      const injected = this.injectDbmQuery(span, sql, service.name, true)
      if (injected !== sql) {
        if (typeof payload.sqlText === 'string') {
          payload.sqlText = injected
        } else {
          // Payloads are lazy, but their parameters may already be resolved or shared with the Request.
          // Resolve the new SQL again so its length and encoding agree with the serialized value.
          const input = { ...parameter, value: injected, length: undefined }
          const replacement = parameter.data ? ctx.self.resolveRequestParameter(input) : input
          const outgoing = [...parameters]
          outgoing[index] = replacement
          if (payload.parameters) {
            payload.parameters = outgoing
          } else {
            payload.request = { parameters: outgoing }
          }
        }
      }
    }
    return ctx.currentStore
  }

  /**
   * @param {{ parentStore?: { span?: import('../../..').Span } }} ctx
   */
  bindAsyncStart (ctx) {
    return ctx.parentStore
  }

  /**
   * @param {{ currentStore: { span: import('../../..').Span } }} ctx
   */
  asyncEnd (ctx) {
    this.finish(ctx)
  }
}

module.exports = TediousPlugin
