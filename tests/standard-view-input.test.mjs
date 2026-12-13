import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import test from 'node:test'
import {installDom, removeDom} from './helpers/jsdom.mjs'
import {loadComponent} from './helpers/component-fixture.mjs'

const dom = installDom()
const require = createRequire(import.meta.url)
const {createElement} = require('react')
const {cleanup, render, within} = require('@testing-library/react')

const {StandardView} = await loadComponent('src/features/plugins/StandardView.tsx', {
  react: require('react'),
  './standardPages': {useStandardPages: () => [], isDetailHeader: () => false},
  './ContentList': {ContentList: () => null},
  '../../shared/ActionMenu': {ActionMenu: () => null},
  '../../shared/ListSkeleton': {ListSkeleton: () => null},
  '../../shared/Artwork': {Artwork: () => null},
  '../../shared/icons': {ResourceIcon: () => null},
  './standard.module.css': {__esModule: true, default: new Proxy({}, {get: (_, name) => String(name)})}
})

test.afterEach(cleanup)
test.after(() => removeDom(dom))

function page(props) {
  const roots = [1]
  const row = {children: [], actions: {}}
  const model = {component: 'Input', props}
  return {
    id: 1,
    declaration: {id: 'input', title: '输入测试', renderer: 'standard', registration: 'view'},
    inputKey: id => id,
    memory: {input: new Map()},
    status: () => ({loading: false, error: false}),
    event: async () => {},
    runtime: {
      tree: {
        roots,
        subscribe: () => () => {},
        row: () => row,
        model: () => model
      }
    }
  }
}

test('labelPosition above renders a visible label tied to the input', () => {
  const view = render(createElement(StandardView, {page: page({label: '搜索歌曲', value: '', labelPosition: 'above'})}))
  const input = view.getByLabelText('搜索歌曲')
  const field = input.closest('label')
  assert.ok(field, 'input is wrapped in its label element')
  assert.match(field.textContent, /搜索歌曲/)
  assert.equal(field.querySelector('input'), input)
  assert.equal(input.hasAttribute('aria-label'), false, 'the label element provides the accessible name')
})

test('the default keeps the label accessible without rendering it', () => {
  const view = render(createElement(StandardView, {page: page({label: '搜索歌曲', value: ''})}))
  const input = view.getByLabelText('搜索歌曲')
  assert.equal(input.closest('label'), null)
  assert.equal(within(view.container).queryByText('搜索歌曲'), null)
})
