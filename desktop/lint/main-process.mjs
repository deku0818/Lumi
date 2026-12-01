import { fileURLToPath } from 'node:url'
import { getPropertyName, ReferenceTracker } from '@eslint-community/eslint-utils'
import { cruise } from 'dependency-cruiser'
import manifest from '../package.json' with { type: 'json' }

const { output } = await cruise([manifest.main], {
  baseDir: fileURLToPath(new URL('../', import.meta.url)),
  exclude: '(^|/)node_modules/',
})
export const mainProcessFiles = output.modules
  .filter(module => !module.coreModule && !module.couldNotResolve && /\.[cm]?[jt]sx?$/.test(module.source))
  .map(module => module.source)

const restricted = Object.fromEntries(['spawnSync', 'execSync', 'execFileSync']
  .map(name => [name, { [ReferenceTracker.READ]: true }]))
const modules = { child_process: restricted, 'node:child_process': restricted }
const namespace = { ...restricted, default: restricted }
const importPromise = { then: { [ReferenceTracker.CALL]: true } }

export const noSyncChildProcess = {
  meta: { schema: [], messages: {
    blocking: '{{name}} blocks the Electron main process. Use spawn or asynchronous execFile.',
  } },
  create(context) {
    const tracker = new ReferenceTracker(context.sourceCode.scopeManager.globalScope, { mode: 'legacy' })
    function reportBlocking(node, name) {
      context.report({ node, messageId: 'blocking', data: { name } })
    }
    function report(references) {
      for (const ref of references) {
        reportBlocking(ref.node, ref.path.at(-1))
      }
    }
    function reportBinding(pattern, scope, exports) {
      if (pattern.type === 'AssignmentPattern') {
        reportBinding(pattern.left, scope, exports)
      } else if (pattern.type === 'Identifier') {
        for (const reference of scope.set.get(pattern.name).references) {
          if (reference.isRead()) report(tracker.iteratePropertyReferences(reference.identifier, exports))
        }
      } else if (pattern.type === 'ObjectPattern') {
        for (const property of pattern.properties) {
          const name = getPropertyName(property)
          if (!Object.hasOwn(exports, name)) continue
          if (exports[name][ReferenceTracker.READ]) reportBlocking(property, name)
          else reportBinding(property.value, scope, exports[name])
        }
      }
    }
    return {
      Program() {
        report(tracker.iterateCjsReferences(modules))
        report(tracker.iterateEsmReferences(modules))
      },
      ImportExpression(node) {
        if (!Object.hasOwn(modules, node.source.value)) return
        if (node.parent.type === 'AwaitExpression') {
          report(tracker.iteratePropertyReferences(node.parent, namespace))
          return
        }
        for (const { node: call } of tracker.iteratePropertyReferences(node, importPromise)) {
          const [callback] = call.arguments
          if (callback?.type === 'ArrowFunctionExpression' || callback?.type === 'FunctionExpression') {
            const [param] = callback.params
            if (param) reportBinding(param, context.sourceCode.getScope(callback), namespace)
          }
        }
      },
    }
  },
}
