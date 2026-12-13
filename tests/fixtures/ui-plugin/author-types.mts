import {element, type Models} from '@bilimusic/plugin-ui'
import {Button, components} from '@bilimusic/plugin-ui/preact'
import {h} from 'preact'

const props: Models['Button'] = {label: '刷新', onPress: () => 'refresh'}
element('Button', props)
h(components.Button, props)
h(Button, props)
