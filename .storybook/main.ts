import type {StorybookConfig} from '@storybook/react-vite'
const config: StorybookConfig = {
  framework: '@storybook/react-vite',
  stories: ['../tests/ui/**/*.stories.tsx'],
  core: {disableTelemetry: true},
  async viteFinal(base) {
    // This build never creates an application provenance record or a mobile bundle.
    return {...base, publicDir: false, plugins: (base.plugins ?? []).filter(plugin => !String((plugin as {name?: string})?.name).startsWith('bilimusic-'))}
  }
}
export default config
