/** Selects a bounded message window around a source message, retaining positions and omitted-gap counts. */
export interface ThreadWindowEntry<T> {
  message: T
  position: number
  omitted_before: number
}

export interface ThreadWindow<T> {
  entries: ThreadWindowEntry<T>[]
  source_found: boolean
  loaded_messages: number
  omitted_after: number
}

/** Selects the first five messages and five messages on either side of `sourceId`. */
export function threadWindow<T extends { id: string }>(messages: T[], sourceId: string): ThreadWindow<T> {
  const trigger = messages.findIndex(message => message.id === sourceId)
  const selected = messages.map((message, index) => ({ message, index }))
    .filter(({ index }) => index < 5 || (trigger >= 0 && Math.abs(index - trigger) <= 5))
  let previous = -1
  const entries = selected.map(({ message, index }) => {
    const omitted_before = index - previous - 1
    previous = index
    return { message, position: index + 1, omitted_before }
  })
  return { entries, source_found: trigger >= 0, loaded_messages: messages.length, omitted_after: messages.length - previous - 1 }
}
