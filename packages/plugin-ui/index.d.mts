import { type Models } from './registry.mjs';
export type { Models } from './registry.mjs';
export type StandardAction<T = unknown> = {
    action: string;
    payload?: T;
    navigation?: 'push';
};
export type View<T> = (page: string, initial: T) => Promise<(message: unknown) => Promise<unknown>>;
type Lifecycle<T> = {
    update?: (value: T) => unknown;
    close?: () => unknown;
};
export declare function element<K extends keyof Models>(component: K, model: Models[K], ...children: Element[]): HTMLElement;
export declare function defineView<T>(mount: (root: HTMLElement, initial: T) => void | Lifecycle<T> | Promise<void | Lifecycle<T>>): View<T>;
