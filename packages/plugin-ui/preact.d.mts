import { type ComponentType } from 'preact';
import { type View } from './index.mjs';
import type { Models } from './registry.mjs';
type HostComponent<K extends keyof Models> = ComponentType<Models[K]> & {
    displayName: string;
};
export declare const Stack: HostComponent<"Stack">;
export declare const Grid: HostComponent<"Grid">;
export declare const Text: HostComponent<"Text">;
export declare const Button: HostComponent<"Button">;
export declare const Input: HostComponent<"Input">;
export declare const Tabs: HostComponent<"Tabs">;
export declare const Skeleton: HostComponent<"Skeleton">;
export declare const Artwork: HostComponent<"Artwork">;
export declare const TrackRow: HostComponent<"TrackRow">;
export declare const TrackList: HostComponent<"TrackList">;
export declare const VideoPicker: HostComponent<"VideoPicker">;
export declare const Menu: HostComponent<"Menu">;
export declare const Status: HostComponent<"Status">;
export declare const components: {
    [K in keyof Models]: ComponentType<Models[K]>;
};
export declare function preactView<T>(App: ComponentType<{
    state: T;
}>): View<T>;
export {};
