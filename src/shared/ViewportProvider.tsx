import {useLayoutEffect, type ReactNode} from 'react'
import {installViewport} from './viewportRuntime'
import type {ViewRect} from './viewportGeometry'
export function ViewportProvider({children, host}: {readonly children: ReactNode; readonly host?: ViewRect}) {
  useLayoutEffect(() => {
    const probe = document.createElement('div')
    probe.className = 'ui-inset-probe'
    probe.hidden = true
    document.body.appendChild(probe)
    const stop = installViewport(probe, host)
    return () => {
      stop()
      probe.remove()
    }
  }, [host])
  return children
}
