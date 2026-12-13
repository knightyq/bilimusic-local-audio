import {useState} from 'react'
import {artworkThumbnail} from '../../shared/artworkThumbnail'
import {useDesktopExtensions} from './host'

function Cover({url}: Readonly<{url: string}>) {
  const [loaded, setLoaded] = useState(false)
  const [retry, setRetry] = useState(false)
  const thumbnail = artworkThumbnail(url)
  const src = (!retry && thumbnail) || url
  return <img key={src} src={src} alt="" decoding="async" referrerPolicy="no-referrer" data-ready={loaded || undefined} onLoad={() => setLoaded(true)} onError={() => setRetry(true)} />
}

// Keep the image inside the host. No artwork URLs in theme variables,
// plugin appearance events, local storage, or DOM polling.
export function ThemeBackdrop({cover}: Readonly<{cover?: string}>) {
  const source = useDesktopExtensions(state => state.themeBackdrop)
  if (!source) return null
  const url = source === 'nowPlaying' && cover?.replace(/^(?:http:)?\/\//, 'https://')
  return (
    <div className="theme-backdrop" aria-hidden="true">
      <div className="theme-backdrop-image">{url && <Cover key={url} url={url} />}</div>
    </div>
  )
}
