import {releases} from '../releases.mjs'

// Exercise active downloads even when production distribution is suspended.
export const fixture = {
  version: releases.version,
  platforms: releases.platforms.map(row => {
    if (row.status !== 'pending') return row
    const suffix = 'v' + (row.version || releases.version) + '/' + row.file
    return {...row, status: 'available', channels: [{id: 'github', url: 'https://github.com/licpp/BiliMusic-Desktop/releases/download/' + suffix}], cnbUrl: 'https://cnb.cool/bilimusic-desktop/releases/-/releases/download/' + suffix}
  })
}
