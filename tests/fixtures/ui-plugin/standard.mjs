import {h} from 'preact'
import {preactView, components} from '@bilimusic/plugin-ui/preact'
const {Button, Stack} = components
export default preactView(({state}) => h(Stack, null, h(Button, {label: state, onPress: () => state})))
