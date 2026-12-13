import {h, render, type ComponentChildren, type ComponentType} from 'preact'
import {defineView, type View} from './index.mjs'
import type {Models} from './registry.mjs'

type HostComponent<K extends keyof Models> = ComponentType<Models[K]> & {displayName: string}

// The marker is the canonical component name, not the Remote DOM tag: build
// tools normalize component references from it, and it must survive minification
// and evaluation by a bundler that does not preserve function names.
function hostComponent<K extends keyof Models>(name: K): HostComponent<K> {
  const component = (({children, ...model}: Models[K] & {children?: ComponentChildren}) =>
    h('bm-' + name.toLowerCase(), {model}, children)) as unknown as HostComponent<K>
  component.displayName = name
  Object.defineProperty(component, Symbol.for('bilimusic.host-component'), {value: name})
  return component
}

export const Stack = hostComponent('Stack')
export const Grid = hostComponent('Grid')
export const Text = hostComponent('Text')
export const Button = hostComponent('Button')
export const Input = hostComponent('Input')
export const Tabs = hostComponent('Tabs')
export const Skeleton = hostComponent('Skeleton')
export const Artwork = hostComponent('Artwork')
export const TrackRow = hostComponent('TrackRow')
export const TrackList = hostComponent('TrackList')
export const VideoPicker = hostComponent('VideoPicker')
export const Menu = hostComponent('Menu')
export const Status = hostComponent('Status')

export const components: {[K in keyof Models]: ComponentType<Models[K]>} = {
  Stack,
  Grid,
  Text,
  Button,
  Input,
  Tabs,
  Skeleton,
  Artwork,
  TrackRow,
  TrackList,
  VideoPicker,
  Menu,
  Status
}

export function preactView<T>(App: ComponentType<{state: T}>): View<T> {
  return defineView<T>((root, initial) => {
    const update = (state: T) => render(h(App, {state}), root)
    update(initial)
    return {update, close: () => render(null, root)}
  })
}
