import type {NetworkServeCapability} from '../../packages/plugin-sdk/sdk.mjs'

// LAN and public listeners stay reserved after v0 (D-29). The marker is always
// present so plugins can degrade without probing, and the host never binds a
// non-loopback socket. Ordinary users only see the disabled row in settings.
export const networkServeCapability: NetworkServeCapability = Object.freeze({
  loopback: true,
  lan: false,
  public: false,
  reserved: Object.freeze(['lan'])
})
