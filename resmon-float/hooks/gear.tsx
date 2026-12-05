import type { ClientModule } from 'claude-code'

// A clickable gear: a left click posts to the hooks module, which opens the settings pane.
const Gear: ClientModule<null, boolean> = (_props, surface) => {
  if (surface.state === undefined) {
    surface.onPointer(ev => {
      if (ev.type === 'up' && ev.button === 'left') surface.post({ open: true })
    })
    surface.setState(true)
  }
  const { Text } = surface.elements

  return <Text dimColor>⚙</Text>
}

export default Gear
