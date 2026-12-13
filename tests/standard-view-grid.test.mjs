import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import test from 'node:test'
import {installDom, removeDom} from './helpers/jsdom.mjs'
import {loadComponent} from './helpers/component-fixture.mjs'

const dom = installDom()
const require = createRequire(import.meta.url)
const {createElement} = require('react')
const {cleanup, render} = require('@testing-library/react')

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
  const model = {component: 'Grid', props}
  return {
    id: 1,
    declaration: {id: 'grid', title: '网格测试', renderer: 'standard', registration: 'view'},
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

test('minColumnWidth drives an auto-fit track without fixed columns', () => {
  const view = render(createElement(StandardView, {page: page({minColumnWidth: 180})}))
  const grid = view.container.querySelector('[data-min-column="180"]')
  assert.ok(grid)
  assert.equal(grid.style.getPropertyValue('--min-column'), '180px')
  assert.equal(grid.style.getPropertyValue('--columns'), '')
})

test('columns keeps the existing fixed track rule', () => {
  const view = render(createElement(StandardView, {page: page({columns: 3})}))
  const grid = view.container.querySelector('[data-virtual-scroll]').firstElementChild
  assert.equal(grid.hasAttribute('data-min-column'), false)
  assert.equal(grid.style.getPropertyValue('--columns'), '3')
})
