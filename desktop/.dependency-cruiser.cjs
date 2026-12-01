const { builtinModules } = require('node:module')

const builtins = builtinModules.map(name => name.replaceAll('.', '\\.')).join('|')

module.exports = {
  forbidden: [{
    name: 'renderer-runtime-boundary',
    severity: 'error',
    comment: 'Use the window.lumi preload API for native operations.',
    from: { path: '^src/' },
    to: {
      reachable: true,
      path: ['^electron(?:/|$)', '(?:^|/)node_modules/electron/', '^node:', `^(?:${builtins})$`],
    },
  }],
  options: {
    tsConfig: { fileName: 'tsconfig.json' },
    tsPreCompilationDeps: false,
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['browser', 'import', 'default'],
      mainFields: ['browser', 'module', 'main'],
      aliasFields: ['browser'],
    },
  },
}
