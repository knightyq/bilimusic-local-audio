export const bindings = {
    'Stack': { 'events': [], 'children': true },
    'Grid': { 'events': [], 'children': true },
    'Text': { 'events': [], 'children': false },
    'Button': { 'events': ['press'], 'children': false },
    'Input': { 'events': ['input', 'submit'], 'children': false },
    'Tabs': { 'events': ['change'], 'children': false },
    'Skeleton': { 'events': [], 'children': false },
    'Artwork': { 'events': [], 'children': false },
    'TrackRow': { 'events': ['press', 'menu', 'selectVideo'], 'children': false, 'capability': 'bilimusic.content.browse' },
    'TrackList': { 'events': ['range', 'press', 'menu', 'selectVideo'], 'children': false, 'capability': 'bilimusic.content.browse' },
    'VideoPicker': { 'events': ['select', 'cancel'], 'children': false, 'capability': 'catalog.search' },
    'Menu': { 'events': ['select'], 'children': false },
    'Status': { 'events': ['retry', 'refresh'], 'children': false }
};
export const limits = { 'pageEntries': 200, 'batchBytes': 65536, 'unacknowledged': 4, 'nodes': 4096, 'depth': 32, 'icons': 64, 'navigationDepth': 8, 'navigationBytes': 131072 };
