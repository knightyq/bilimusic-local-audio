export type Change = {
    kind: 'create' | 'update' | 'text' | 'move' | 'insert' | 'remove' | 'listen' | 'unlisten';
    node: number;
    parent?: number;
    index?: number;
    value?: unknown;
    event?: string;
    action?: string;
};
type Batch = {
    page: string;
    baseRevision: string;
    sequence: number;
    revision: string;
    changes: Change[];
};
type Current = {
    batch: Batch;
    full: boolean;
    last: boolean;
};
export declare function transfer(page: string): {
    readonly pending: boolean;
    readonly revision: string;
    clear: () => void;
    reset(message: {
        sequence: number;
        revision: string;
    }): void;
    ack(message: {
        sequence: number;
        revision: string;
    }): Current | Record<string, never>;
    send(changes: Change[], full: boolean): Current | Record<string, never>;
};
export {};
