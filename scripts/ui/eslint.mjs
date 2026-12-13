import {declaration} from './policy.mjs'

function attribute(element, key) {
  return element.attributes.find(attr => attr.type === 'JSXAttribute' && attr.name.name === key)
}
function hasName(node) {
  const opening = node.openingElement
  if (
    ['aria-label', 'aria-labelledby', 'title'].some(key => {
      const attr = attribute(opening, key)
      return attr?.value && (attr.value.type !== 'Literal' || String(attr.value.value).trim())
    })
  )
    return true
  return node.children.some(child => {
    if (child.type === 'JSXText') return child.value.trim().length > 0
    if (child.type === 'JSXElement') return child.openingElement.name.name !== 'svg' && hasName(child)
    return child.type === 'JSXExpressionContainer' && !['JSXElement', 'JSXEmptyExpression'].includes(child.expression.type)
  })
}

function valueText(source, expr) {
  if (!expr) return ''
  return expr.type === 'Literal' ? String(expr.value) : source.getText(expr)
}
function inlineRule(context) {
  const source = context.sourceCode
  const report = (node, fields) => context.report({node, message: JSON.stringify(fields)})
  function check(node, selector, property, value) {
    const issue = declaration(property, value)
    if (issue) report(node, [issue, selector, property, value])
  }
  function inspectElement(node) {
    const opening = node.openingElement
    const tag = source.getText(opening.name)
    const selector = tag + ' ' + valueText(source, attribute(opening, 'className')?.value)
    if (tag === 'select') report(opening, ['shared-control', selector, 'element', tag])
    if (tag === 'button' && !hasName(node))
      report(opening, [
        'button-name',
        selector,
        'children',
        node.children
          .map(child => source.getText(child))
          .join('')
          .trim()
      ])
    const style = attribute(opening, 'style')?.value?.expression
    if (style?.type !== 'ObjectExpression') return
    for (const prop of style.properties) {
      if (prop.type !== 'Property') continue
      check(prop, selector, prop.key.name ?? valueText(source, prop.key), valueText(source, prop.value))
    }
  }
  return {
    JSXElement: inspectElement,
    AssignmentExpression(node) {
      if (node.left.type !== 'MemberExpression') return
      const target = source.getText(node.left.object)
      const prop = node.left.property.name ?? node.left.property.value
      if (prop === 'cssText' || prop === 'adoptedStyleSheets' || (prop === 'textContent' && /style/i.test(target))) report(node, ['dynamic-style', target, prop, valueText(source, node.right)])
      if (prop && target.endsWith('.style')) check(node, target, prop, valueText(source, node.right))
    },
    CallExpression(node) {
      if (node.callee.type !== 'MemberExpression') return
      const prop = node.callee.property.name
      const target = source.getText(node.callee.object)
      if (prop === 'insertRule' || (prop === 'createElement' && node.arguments[0]?.value === 'style')) report(node, ['dynamic-style', target, prop, valueText(source, node.arguments[0])])
      if (prop === 'setProperty' && target.endsWith('.style')) check(node, target, valueText(source, node.arguments[0]), valueText(source, node.arguments[1]))
    }
  }
}
export const rule = {meta: {type: 'problem', schema: []}, create: inlineRule}
export default {rules: {surface: rule}}
