import stylelint from 'stylelint'
import {inspectCSS} from './policy.mjs'

const ruleName = 'bilimusic/surface'
const rule = enabled => (root, result) => {
  if (!enabled) return
  const file = (root.source?.input.file ?? '').replaceAll('\\', '/')
  inspectCSS(root, file, (node, finding) => {
    stylelint.utils.report({ruleName, result, node, message: JSON.stringify(finding)})
  })
}
rule.ruleName = ruleName
export default stylelint.createPlugin(ruleName, rule)
