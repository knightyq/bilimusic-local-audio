import {defineView, element} from '@bilimusic/plugin-ui'

function button(label, action) {
  return element('Button', {label, onPress: () => action})
}

export default defineView((root, initial) => {
  const update = state => {
    const manage = button('账号与歌单', 'manage')
    if (state.connect) {
      root.replaceChildren(element('Stack', {gap: 'medium'}, button('连接网易云音乐', 'connect'), manage))
      return
    }
    const buttons = element('Stack', {direction: 'row', gap: 'small'}, button('刷新', 'refresh'), manage)
    const heading = element('Text', {value: state.label + ' · ' + state.day, tone: 'secondary', lines: 1})
    const items = [heading, buttons]
    if (state.status === 'confirm_empty') {
      items.push(element('Text', {value: '本次推荐为空，是否清空当前列表？'}), button('确认清空', 'confirm'))
    } else if (state.status === 'stale') {
      items.push(element('Text', {value: '刷新失败，保留上次推荐', tone: 'secondary'}))
    }
    if (state.directory) items.push(element('TrackList', {snapshot: state.directory}))
    else if (state.status !== 'confirm_empty') items.push(element('Text', {value: state.status === 'empty' ? '暂无推荐' : '读取失败，请重试'}))
    root.replaceChildren(...items)
  }
  update(initial)
  return {update}
})
