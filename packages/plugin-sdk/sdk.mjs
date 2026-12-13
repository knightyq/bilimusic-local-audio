import { EVENTS, METHODS, PluginError, validateArgs } from './contract.mjs';
export { HOST_API_VERSION, PluginError } from './contract.mjs';
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
function encodeBytes(bytes) {
    const chunks = [];
    let chunk = '';
    for (let i = 0; i < bytes.length; i += 3) {
        const value = (bytes[i] << 16) | ((bytes[i + 1] || 0) << 8) | (bytes[i + 2] || 0);
        chunk += alphabet[(value >>> 18) & 63] + alphabet[(value >>> 12) & 63] + (i + 1 < bytes.length ? alphabet[(value >>> 6) & 63] : '=') + (i + 2 < bytes.length ? alphabet[value & 63] : '=');
        if (chunk.length === 8192) {
            chunks.push(chunk);
            chunk = '';
        }
    }
    chunks.push(chunk);
    return chunks.join('');
}
function decodeBytes(encoded) {
    if (typeof encoded !== 'string' || encoded.length % 4 !== 0 || encoded.length > 24 * 1024 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
        throw new PluginError('invalid_argument', 'Invalid SDK byte payload');
    }
    let padding = 0;
    if (encoded.endsWith('=='))
        padding = 2;
    else if (encoded.endsWith('='))
        padding = 1;
    const bytes = new Uint8Array((encoded.length / 4) * 3 - padding);
    for (let i = 0, j = 0; i < encoded.length; i += 4, j += 3) {
        const value = (alphabet.indexOf(encoded[i]) << 18) | (alphabet.indexOf(encoded[i + 1]) << 12) | (Math.max(0, alphabet.indexOf(encoded[i + 2])) << 6) | Math.max(0, alphabet.indexOf(encoded[i + 3]));
        bytes[j] = value >>> 16;
        if (j + 1 < bytes.length)
            bytes[j + 1] = value >>> 8;
        if (j + 2 < bytes.length)
            bytes[j + 2] = value;
    }
    return bytes;
}
const reservedMessageKeys = new Set(['__proto__', 'constructor', 'prototype', '$bytes']);
function convertBytes(value) {
    if (value.byteLength > 16 * 1024 * 1024)
        throw new PluginError('limit_exceeded', 'SDK byte payload is too large');
    return { $bytes: encodeBytes(value) };
}
function convertArray(value, mode, depth) {
    if (value.length > 10_000)
        throw new PluginError('limit_exceeded', 'SDK array is too large');
    return Array.from(value, item => convert(item, mode, depth + 1));
}
function convertObject(value, mode, depth) {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype)
        throw new PluginError('invalid_argument', 'SDK message must use plain objects');
    const source = value;
    const keys = Object.keys(value);
    if (mode === 'decode' && keys.length === 1 && own(value, '$bytes'))
        return decodeBytes(source.$bytes);
    const result = {};
    for (const key of keys) {
        if (reservedMessageKeys.has(key))
            throw new PluginError('invalid_argument', 'SDK message contains a reserved key');
        if (source[key] !== undefined)
            result[key] = convert(source[key], mode, depth + 1);
    }
    return result;
}
function convert(value, mode, depth) {
    if (depth > 32)
        throw new PluginError('invalid_argument', 'SDK message is nested too deeply');
    if (value === undefined || value === null)
        return null;
    if (mode === 'encode' && value instanceof Uint8Array)
        return convertBytes(value);
    if (typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)))
        return value;
    if (Array.isArray(value))
        return convertArray(value, mode, depth);
    if (typeof value !== 'object')
        throw new PluginError('invalid_argument', 'SDK message contains an unsupported value');
    return convertObject(value, mode, depth);
}
export const encodeSdkValue = (value) => convert(value, 'encode', 0);
export const decodeSdkValue = (value) => convert(value, 'decode', 0);
export function sdkError(error) {
    if (error instanceof PluginError)
        return error;
    if (error && typeof error.code === 'string' && typeof error.message === 'string') {
        return new PluginError(error.code, error.message, error);
    }
    return new PluginError('internal', 'Plugin SDK operation failed');
}
function bind(registrations, id, value) {
    if (registrations.has(id))
        throw new PluginError('conflict', 'Plugin callback is already registered');
    registrations.set(id, value);
    return () => {
        if (registrations.get(id) === value)
            registrations.delete(id);
    };
}
function checkSubscription(listeners, name, handler) {
    if (!own(EVENTS, name))
        throw new PluginError('unsupported', 'Unknown plugin SDK event');
    if (typeof handler !== 'function')
        throw new PluginError('invalid_argument', 'SDK event handler must be a function');
    if (!listeners.has(name))
        listeners.set(name, new Set());
    return listeners.get(name);
}
const isCallOptions = (value) => {
    const signal = value?.signal;
    return Boolean(signal && typeof signal.aborted === 'boolean' && typeof signal.addEventListener === 'function' && typeof signal.removeEventListener === 'function');
};
export function createSdk(transport) {
    if (typeof transport?.request !== 'function')
        throw new TypeError('SDK transport requires a request function');
    const sdk = Object.create(null);
    const commands = new Map();
    const views = new Map();
    const extensions = new Map();
    const extensionCleanup = new Map();
    const listeners = new Map();
    const unsubscribe = new Map();
    let programmaticDepth = 0;
    async function executeCommand(id, data) {
        const callback = commands.get(id);
        if (!callback)
            throw new PluginError('not_found', 'Command handler is not registered');
        programmaticDepth++;
        try {
            return decodeSdkValue(encodeSdkValue(await callback(data ?? null, { trigger: 'programmatic' })));
        }
        finally {
            programmaticDepth--;
        }
    }
    const local = {
        'commands.bind': (id, callback) => bind(commands, id, callback),
        'commands.execute': (id, data) => executeCommand(id, data),
        'views.handle': (id, handlers) => bind(views, id, Object.freeze({ ...handlers })),
        'extensions.provide': (descriptor, callback) => {
            const info = descriptor;
            const id = `${info.contract}@${info.version}`;
            const release = bind(extensions, id, callback);
            let deregister;
            try {
                deregister = transport.register?.('extension', id, info);
            }
            catch (error) {
                release();
                throw sdkError(error);
            }
            const off = () => {
                if (extensionCleanup.get(id) !== off)
                    return;
                extensionCleanup.delete(id);
                release();
                if (typeof deregister === 'function')
                    deregister();
            };
            extensionCleanup.set(id, off);
            return off;
        }
    };
    function validateCall(method, args) {
        const options = isCallOptions(args.at(-1)) ? args.pop() : undefined;
        if (options?.signal.aborted)
            throw new PluginError('cancelled', 'Plugin SDK request was cancelled');
        while (args.length && args.at(-1) === undefined)
            args.pop();
        validateArgs(method, args);
        return options;
    }
    async function request(method, args) {
        const options = validateCall(method, args);
        const canonicalOptions = programmaticDepth > 0 ? { ...options, programmatic: true } : options;
        try {
            return decodeSdkValue(await transport.request(method, encodeSdkValue(args), canonicalOptions));
        }
        catch (error) {
            throw sdkError(error);
        }
    }
    for (const [method, definition] of Object.entries(METHODS)) {
        const [namespace, name] = method.split('.');
        sdk[namespace] ??= Object.create(null);
        sdk[namespace][name] = (...args) => {
            if (!definition.local)
                return request(method, args);
            if (method === 'commands.execute')
                return Promise.resolve().then(() => {
                    validateCall(method, args);
                    return executeCommand(...args);
                });
            validateArgs(method, args);
            return local[method](...args);
        };
    }
    function subscribe(name, handler) {
        const group = checkSubscription(listeners, name, handler);
        const registration = { handler: handler };
        if (!group.size)
            unsubscribe.set(name, transport.subscribe?.(name));
        group.add(registration);
        return () => {
            if (!group.delete(registration))
                return;
            if (group.size === 0) {
                const dispose = unsubscribe.get(name);
                unsubscribe.delete(name);
                listeners.delete(name);
                if (typeof dispose === 'function')
                    dispose();
            }
        };
    }
    for (const [namespace, api] of Object.entries(sdk)) {
        if (Object.keys(EVENTS).some(name => name.startsWith(`${namespace}.`))) {
            api.on = (event, handler) => subscribe(`${namespace}.${event}`, handler);
        }
        if (namespace === 'settings')
            api.onChanged = handler => api.on('changed', (event) => handler(event.value));
        if (namespace === 'blob')
            api.onChanged = handler => subscribe('storage.changed', (event) => handler(event.value));
        Object.freeze(api);
    }
    async function dispatch(method, args) {
        const message = decodeSdkValue(args);
        switch (method) {
            case 'command': {
                const callback = commands.get(message.id);
                if (!callback)
                    throw new PluginError('not_found', 'Command handler is not registered');
                return encodeSdkValue(await callback(message.args, message.context));
            }
            case 'view': {
                const handlers = views.get(message.id);
                const action = message.action;
                const callback = handlers && own(handlers, action) ? handlers[action] : undefined;
                if (!callback)
                    throw new PluginError('not_found', 'Plugin view handler is not registered');
                return encodeSdkValue(await callback(message.payload, message.window));
            }
            case 'extension': {
                const callback = extensions.get(`${message.contract}@${message.version}`);
                if (!callback)
                    throw new PluginError('not_found', 'Plugin extension provider is not registered');
                return encodeSdkValue(await callback({ method: message.method, input: message.input }));
            }
            case 'event': {
                const callbacks = listeners.get(message.event) ?? [];
                await Promise.allSettled([...callbacks].map(({ handler }) => Promise.resolve().then(() => handler(message.payload))));
                return null;
            }
            default:
                throw new PluginError('unsupported', 'Unknown plugin SDK dispatch method');
        }
    }
    function dispose() {
        for (const release of unsubscribe.values())
            if (typeof release === 'function')
                release();
        for (const release of extensionCleanup.values())
            release();
        unsubscribe.clear();
        listeners.clear();
        commands.clear();
        views.clear();
        extensions.clear();
    }
    return { sdk: Object.freeze(sdk), dispatch, dispose };
}
