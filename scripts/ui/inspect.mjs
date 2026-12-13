import {Linter} from 'eslint'
import tseslint from 'typescript-eslint'
import stylelint from 'stylelint'
import {read} from './inventory.mjs'
import plugin from './eslint.mjs'
import css from './stylelint.mjs'
const linter = new Linter()
const config = {files: ['**/*.{tsx,ts,js,mjs,cjs,jsx}'], languageOptions: {parser: tseslint.parser, parserOptions: {ecmaFeatures: {jsx: true}}}, plugins: {bilimusic: plugin}, rules: {'bilimusic/surface': 'error'}}
export function checkScript(file, code) {
  const reports = linter.verify(code, config, {filename: file, allowInlineConfig: false})
  return reports.map(report => {
    if (report.ruleId !== 'bilimusic/surface') throw new Error(file + ' ' + report.message)
    return [file, ...JSON.parse(report.message)]
  })
}
export async function checkStyles(file, code) {
  const {results} = await stylelint.lint({code, codeFilename: file, config: {plugins: [css], rules: {'bilimusic/surface': true}}})
  return results.flatMap(result =>
    result.warnings.map(report => {
      if (report.rule !== 'bilimusic/surface') throw new Error(file + ' ' + report.text)
      return [file, ...JSON.parse(report.text.replace(/ \(bilimusic\/surface\)$/, ''))]
    })
  )
}
export async function inspect(sources) {
  const findings = []
  for (const [file, kind] of sources) {
    if (kind === 'native') continue
    const code = read(file)
    if (kind === 'styles') findings.push(...(await checkStyles(file, code)))
    else if (kind === 'entry') {
      for (const match of code.matchAll(/<([a-z][\w-]*)\b[^>]*\sstyle=(["'])(.*?)\2/gi)) findings.push(...(await checkStyles(file, '.inline-' + match[1] + '{' + match[3] + '}')))
      for (const match of code.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) findings.push(...(await checkStyles(file, match[1])))
    } else findings.push(...checkScript(file, code))
  }
  return findings
}
