import tracer from 'dd-trace'

import { createRequire } from 'node:module'

tracer.init({ plugins: false })
tracer.use('graphql', true)

const require = createRequire(import.meta.url)
const { GraphQLObjectType, GraphQLSchema, GraphQLString } = require('graphql/type')

const schema = new GraphQLSchema({
  query: new GraphQLObjectType({ name: 'Query', fields: { hello: { type: GraphQLString } } }),
})
// A literal AST, because loading the parser would load another entry point.
const document = {
  kind: 'Document',
  definitions: [{
    kind: 'OperationDefinition',
    operation: 'query',
    selectionSet: { kind: 'SelectionSet', selections: [{ kind: 'Field', name: { kind: 'Name', value: 'hello' } }] },
  }],
}

const entry = require(process.env.SUBPATH)
switch (process.env.SUBPATH) {
  case 'graphql/execution':
    entry.execute({ schema, document })
    break
  case 'graphql/graphql':
    entry.graphqlSync({ schema, source: '{ hello }' })
    break
  case 'graphql/language':
    entry.parse('{ hello }')
    break
  case 'graphql/validation':
    entry.validate(schema, document)
}
