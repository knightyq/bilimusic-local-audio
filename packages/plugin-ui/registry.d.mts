export type IconReference = {
    kind: 'host' | 'plugin';
    id: string;
};
export type StackProps = {
    direction?: 'row' | 'column';
    gap?: 'none' | 'small' | 'medium' | 'large';
    padding?: 'none' | 'small' | 'medium' | 'large';
};
export type GridProps = {
    columns: number;
    gap?: 'none' | 'small' | 'medium' | 'large';
} | {
    minColumnWidth: number;
    gap?: 'none' | 'small' | 'medium' | 'large';
};
export type TextProps = {
    value: string;
    tone?: 'primary' | 'secondary' | 'accent' | 'danger';
    lines?: number;
};
export type ButtonProps = {
    label: string;
    icon?: IconReference;
    disabled?: boolean;
    tone?: 'primary' | 'secondary' | 'accent' | 'danger';
};
export type InputProps = {
    label: string;
    value: string;
    placeholder?: string;
    disabled?: boolean;
    labelPosition?: 'hidden' | 'above';
};
export type TabsProps = {
    items: Array<{
        id: string;
        label: string;
    }>;
    selected: string;
};
export type SkeletonProps = {
    variant: 'list' | 'detail' | 'grid';
    rows?: number;
};
export type ArtworkProps = {
    artwork: string;
    label: string;
    shape?: 'cover' | 'avatar';
};
export type TrackRowProps = {
    snapshot: string;
    sourceEntryId: string;
    rank?: number;
};
export type TrackListProps = {
    snapshot: string;
    ranked?: boolean;
};
export type VideoPickerProps = {
    snapshot: string;
    sourceEntryId: string;
};
export type MenuProps = {
    label: string;
    items: Array<{
        id: string;
        label: string;
        icon?: IconReference;
        disabled?: boolean;
    }>;
};
export type StatusProps = {
    state: 'loading' | 'empty' | 'error' | 'stale' | 'ready';
    message?: string;
};
export type Models = {
    Stack: StackProps & {};
    Grid: GridProps & {};
    Text: TextProps & {};
    Button: ButtonProps & {
        onPress?: (value: void) => unknown;
    };
    Input: InputProps & {
        onInput?: (value: string) => unknown;
        onSubmit?: (value: string) => unknown;
    };
    Tabs: TabsProps & {
        onChange?: (value: string) => unknown;
    };
    Skeleton: SkeletonProps & {};
    Artwork: ArtworkProps & {};
    TrackRow: TrackRowProps & {
        onPress?: (value: void) => unknown;
        onMenu?: (value: string) => unknown;
        onSelectVideo?: (value: string) => unknown;
    };
    TrackList: TrackListProps & {
        onRange?: (value: {
            start: number;
            end: number;
        }) => unknown;
        onPress?: (value: string) => unknown;
        onMenu?: (value: string) => unknown;
        onSelectVideo?: (value: string) => unknown;
    };
    VideoPicker: VideoPickerProps & {
        onSelect?: (value: string) => unknown;
        onCancel?: (value: void) => unknown;
    };
    Menu: MenuProps & {
        onSelect?: (value: string) => unknown;
    };
    Status: StatusProps & {
        onRetry?: (value: void) => unknown;
        onRefresh?: (value: void) => unknown;
    };
};
export declare const bindings: {
    readonly Stack: {
        readonly events: readonly [];
        readonly children: true;
    };
    readonly Grid: {
        readonly events: readonly [];
        readonly children: true;
    };
    readonly Text: {
        readonly events: readonly [];
        readonly children: false;
    };
    readonly Button: {
        readonly events: readonly ["press"];
        readonly children: false;
    };
    readonly Input: {
        readonly events: readonly ["input", "submit"];
        readonly children: false;
    };
    readonly Tabs: {
        readonly events: readonly ["change"];
        readonly children: false;
    };
    readonly Skeleton: {
        readonly events: readonly [];
        readonly children: false;
    };
    readonly Artwork: {
        readonly events: readonly [];
        readonly children: false;
    };
    readonly TrackRow: {
        readonly events: readonly ["press", "menu", "selectVideo"];
        readonly children: false;
        readonly capability: "bilimusic.content.browse";
    };
    readonly TrackList: {
        readonly events: readonly ["range", "press", "menu", "selectVideo"];
        readonly children: false;
        readonly capability: "bilimusic.content.browse";
    };
    readonly VideoPicker: {
        readonly events: readonly ["select", "cancel"];
        readonly children: false;
        readonly capability: "catalog.search";
    };
    readonly Menu: {
        readonly events: readonly ["select"];
        readonly children: false;
    };
    readonly Status: {
        readonly events: readonly ["retry", "refresh"];
        readonly children: false;
    };
};
export declare const limits: {
    readonly pageEntries: 200;
    readonly batchBytes: 65536;
    readonly unacknowledged: 4;
    readonly nodes: 4096;
    readonly depth: 32;
    readonly icons: 64;
    readonly navigationDepth: 8;
    readonly navigationBytes: 131072;
};
