import { h, render } from 'preact';
import { defineView } from './index.mjs';
// The marker is the canonical component name, not the Remote DOM tag: build
// tools normalize component references from it, and it must survive minification
// and evaluation by a bundler that does not preserve function names.
function hostComponent(name) {
    const component = (({ children, ...model }) => h('bm-' + name.toLowerCase(), { model }, children));
    component.displayName = name;
    Object.defineProperty(component, Symbol.for('bilimusic.host-component'), { value: name });
    return component;
}
export const Stack = hostComponent('Stack');
export const Grid = hostComponent('Grid');
export const Text = hostComponent('Text');
export const Button = hostComponent('Button');
export const Input = hostComponent('Input');
export const Tabs = hostComponent('Tabs');
export const Skeleton = hostComponent('Skeleton');
export const Artwork = hostComponent('Artwork');
export const TrackRow = hostComponent('TrackRow');
export const TrackList = hostComponent('TrackList');
export const VideoPicker = hostComponent('VideoPicker');
export const Menu = hostComponent('Menu');
export const Status = hostComponent('Status');
export const components = {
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
};
export function preactView(App) {
    return defineView((root, initial) => {
        const update = (state) => render(h(App, { state }), root);
        update(initial);
        return { update, close: () => render(null, root) };
    });
}
