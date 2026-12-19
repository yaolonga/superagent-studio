import type { SkillsPageProps } from './model'
import { useSkillsController } from './use-skills'
import { SkillCatalog } from './SkillCatalog'
import { SkillWorkspace } from './SkillWorkspace'
import { SkillUploadConflict } from './SkillUploadConflict'

export function SkillsPage(props: SkillsPageProps) {
  const state = useSkillsController(props)
  return (
    <>
      <SkillCatalog state={state} />
      <SkillWorkspace state={state} />
      <SkillUploadConflict state={state} />
    </>
  )
}
