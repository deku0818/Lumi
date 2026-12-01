import ts from 'typescript'
import { protocol, protocolFields } from './protocol.mjs'

const { methods } = protocol

const branches = type => type?.isUnion() ? type.types : [type]
const optional = field => Boolean(field?.flags & ts.SymbolFlags.Optional)

// Follow only expressions whose value can become the parameter object.
function valueSources(expr, checker) {
  if (ts.isConditionalExpression(expr)) return [expr.whenTrue, expr.whenFalse]
  if (ts.isBinaryExpression(expr)) {
    switch (expr.operatorToken.kind) {
      case ts.SyntaxKind.AmpersandAmpersandToken: return [expr.right]
      case ts.SyntaxKind.BarBarToken:
      case ts.SyntaxKind.QuestionQuestionToken: return [expr.left, expr.right]
    }
  }
  if (ts.isAssertionExpression(expr)) return [expr.type, expr.expression]
  if (ts.isParenthesizedExpression(expr) || ts.isNonNullExpression(expr) || ts.isSatisfiesExpression(expr)) {
    return [expr.expression]
  }
  if (ts.isIdentifier(expr)) {
    const decl = checker.getSymbolAtLocation(expr)?.valueDeclaration
    if (decl && ts.isVariableDeclaration(decl) && decl.initializer && (decl.parent.flags & ts.NodeFlags.Const)) {
      return [decl.type, decl.initializer]
    }
  }
  if (ts.isCallExpression(expr)) {
    const declaration = checker.getResolvedSignature(expr)?.declaration
    const body = declaration?.body
    if (body && body.getSourceFile() === expr.getSourceFile()) {
      if (!ts.isBlock(body)) return [declaration.type, body]
      const values = [declaration.type]
      const visit = node => {
        if (ts.isReturnStatement(node)) {
          if (node.expression) values.push(node.expression)
        } else if (!ts.isFunctionLike(node)) ts.forEachChild(node, visit)
      }
      visit(body)
      return values
    }
  }
}

// Gateway.request is private. Check each wrapper against the wire contract, including
// keys contributed by spreads, variables, and each possible branch of a union.
export default {
  meta: { schema: [], messages: {
    literal: 'Use an RPC method literal from protocol/events.json.',
    params: '{{method}} RPC parameters: {{problem}}. See protocol/events.json.',
  } },
  create(context) {
    const services = context.sourceCode.parserServices
    const checker = services.program.getTypeChecker()
    const undefinedType = checker.getUndefinedType()
    const opaque = ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter | ts.TypeFlags.NonPrimitive
    const openKeys = type => Boolean(type.flags & opaque) || checker.getIndexInfosOfType(type).length > 0
    const mayBeUndefined = (field, node) =>
      checker.isTypeAssignableTo(undefinedType, checker.getTypeOfSymbolAtLocation(field, node))

    // After a spread TS can erase both an index signature and an optional undefined.
    // A later definite write wins, so inspect sources from right to left.
    function checkSpreads(expr, required, problems, path = new Set(), spread = false) {
      if (!expr || path.has(expr)) return
      const nextPath = new Set(path).add(expr)
      const sources = valueSources(expr, checker)
      if (sources) {
        for (const source of sources) checkSpreads(source, required, problems, nextPath, spread)
        return
      }
      if (!ts.isObjectLiteralExpression(expr)) {
        if (spread) {
          for (const type of branches(checker.getTypeAtLocation(expr))) {
            for (const key of required) {
              const field = type.getProperty(key)
              if (field && mayBeUndefined(field, expr)) problems.add(key + ' may be undefined')
            }
          }
        }
        return
      }

      const remaining = new Set(required)
      for (const prop of [...expr.properties].reverse()) {
        if (!ts.isSpreadAssignment(prop)) {
          const field = checker.getSymbolAtLocation(prop.name)
          if (field && remaining.delete(field.name) && spread && mayBeUndefined(field, prop)) {
            problems.add(field.name + ' may be undefined')
          }
          continue
        }
        const source = prop.expression
        const types = branches(checker.getTypeAtLocation(source))
        if (types.some(openKeys)) problems.add('spread only objects with statically known keys')
        checkSpreads(source, remaining, problems, nextPath, true)
        for (const key of remaining) {
          if (types.every(type => {
            const field = type.getProperty(key)
            return field && !optional(field)
          })) remaining.delete(key)
        }
      }
    }

    return {
      CallExpression(node) {
        const call = services.esTreeNodeToTSNodeMap.get(node)
        const owner = checker.getResolvedSignature(call)?.declaration
        if (!owner || !ts.isMethodDeclaration(owner) || owner.name.getText() !== 'request'
          || !ts.isClassDeclaration(owner.parent) || owner.parent.name?.text !== 'Gateway') return

        const [method, params] = node.arguments
        const methodType = method && checker.getTypeAtLocation(call.arguments[0])
        if (!methodType?.isStringLiteral() || !Object.hasOwn(methods, methodType.value)) {
          context.report({ node, messageId: 'literal' })
          return
        }
        const expected = protocolFields(methods[methodType.value].params)
        const type = params && checker.getTypeAtLocation(call.arguments[1])
        const problems = new Set()
        const required = [...expected].filter(([, optional]) => !optional).map(([key]) => key)
        checkSpreads(call.arguments[1], required, problems)
        for (const branch of branches(type)) {
          if (branch && (!(branch.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) || checker.getIndexInfosOfType(branch).length)) {
            problems.add('pass an object with statically known keys')
            continue
          }
          for (const key of required) {
            const field = branch?.getProperty(key)
            if (!field || optional(field)) {
              problems.add('missing ' + key)
              continue
            }
            if (mayBeUndefined(field, call.arguments[1])) problems.add(key + ' may be undefined')
          }
          for (const field of branch?.getProperties() ?? []) {
            if (!expected.has(field.name)) problems.add('unknown ' + field.name)
          }
        }
        if (problems.size) context.report({
          node: params ?? node, messageId: 'params',
          data: { method: methodType.value, problem: [...problems].join(', ') },
        })
      },
    }
  },
}
