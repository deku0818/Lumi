import ts from 'typescript'
import { protocol, protocolFields } from './protocol.mjs'

const { events } = protocol

export default {
  meta: { schema: [], messages: {
    mismatch: '{{event}} payload: {{problem}}. See protocol/events.json.',
  } },
  create(context) {
    const services = context.sourceCode.parserServices
    const checker = services.program.getTypeChecker()

    function check(node) {
      const declaration = services.esTreeNodeToTSNodeMap.get(node)
      const mapping = checker.getTypeAtLocation(declaration)
      if (checker.getIndexInfosOfType(mapping).length) {
        context.report({ node, messageId: 'mismatch', data: {
          event: 'WireEventPayloads', problem: 'list event names explicitly',
        } })
      }
      for (const field of mapping.getProperties()) {
        const event = field.name
        const source = field.valueDeclaration ?? declaration
        const report = problem => context.report({
          node: services.tsNodeToESTreeNodeMap.get(source) ?? node,
          messageId: 'mismatch', data: { event, problem },
        })
        if (!Object.hasOwn(events, event)) {
          report('unknown event')
          continue
        }
        const payload = checker.getTypeOfSymbolAtLocation(field, source)
        const hasOpenIndex = checker.getIndexInfosOfType(payload).some(index => !(index.type.flags & ts.TypeFlags.Never))
        if (!(payload.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) || hasOpenIndex) {
          report('declare an object with explicit fields')
          continue
        }
        const expected = protocolFields(Object.keys(events[event].payload))
        for (const property of payload.getProperties()) {
          const name = property.name
          const optional = Boolean(property.flags & ts.SymbolFlags.Optional)
          const expectedOptional = expected.get(name)
          if (expectedOptional === undefined) {
            report('unknown ' + name)
          } else if (optional !== expectedOptional) {
            report(name + (expectedOptional ? ' must be optional' : ' must be required'))
          }
          expected.delete(name)
        }
        for (const name of expected.keys()) report('missing ' + name)
      }
    }

    return {
      'TSInterfaceDeclaration[id.name="WireEventPayloads"]': check,
      'TSTypeAliasDeclaration[id.name="WireEventPayloads"]': check,
    }
  },
}
