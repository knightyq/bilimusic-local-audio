import test from 'node:test'
import assert from 'node:assert/strict'
import {element} from '@bilimusic/plugin-ui'
import {Button, Stack, components} from '@bilimusic/plugin-ui/preact'

const marker = Symbol.for('bilimusic.host-component')

test('named exports are the aggregate components with canonical metadata', () => {
  assert.equal(Button, components.Button)
  assert.equal(Stack, components.Stack)
  for (const [name, component] of Object.entries(components)) {
    assert.equal(component.displayName, name)
    assert.equal(component[marker], name)
  }
})

test('importing the package stays free of DOM side effects until a view is created', () => {
  assert.equal(typeof globalThis.document, 'undefined')
  const el = element('Button', {label: 'x'})
  assert.equal(typeof globalThis.document, 'object')
  assert.equal(el.localName, 'bm-button')
})
