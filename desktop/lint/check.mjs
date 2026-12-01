import { ESLint } from 'eslint'
import { mainProcessFiles } from './main-process.mjs'

const eslint = new ESLint()
const results = await eslint.lintFiles(['src', ...mainProcessFiles])
const formatter = await eslint.loadFormatter('stylish')
process.stdout.write(formatter.format(results))
if (results.some(result => result.errorCount > 0)) process.exitCode = 1
