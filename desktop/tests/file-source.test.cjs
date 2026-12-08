const assert = require('node:assert/strict')
const test = require('node:test')
const React = require('react')
const {renderToStaticMarkup} = require('react-dom/server')
const {loadRenderer} = require('./renderer-module.cjs')
const {FileSource} = loadRenderer('src/components/FileSource.tsx', {
  process, Buffer, TextEncoder, TextDecoder, setImmediate, clearImmediate,
}, ['react', 'react/*', 'react-dom', 'react-dom/*'])
const render = (text, extension) => renderToStaticMarkup(React.createElement(FileSource, {text, extension, wrap:false}))

test('unknown text extensions render escaped plaintext; supported aliases retain highlighting', () => {
  assert.match(render('<sample>', 'constructor'), /<code>&lt;sample&gt;<\/code>/)
  for (const extension of ['js', 'jsx', 'ts', 'tsx']) assert.match(render('const a = 1', extension), /hljs-keyword/)
  for (const extension of ['html', 'htm']) assert.match(render('<div></div>', extension), /hljs-tag/)
})
