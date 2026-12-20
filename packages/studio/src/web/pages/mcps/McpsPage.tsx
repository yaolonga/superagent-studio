import type { McpsPageProps } from './model'
import { useMcpsController } from './use-mcps'
import { McpCatalog } from './McpCatalog'
import { McpEditor } from './McpEditor'
import { McpDialogs } from './McpDialogs'

export function McpsPage(props: McpsPageProps) {
  const state = useMcpsController(props)
  return (
    <>
      <McpCatalog state={state} />
      <McpEditor state={state} />
      <McpDialogs state={state} />
    </>
  )
}
