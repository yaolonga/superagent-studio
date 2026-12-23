import type { WorkflowTemplate } from '@shared/types'
import { useEffect, useId, useRef, useState } from 'react'
import { client } from '../../api/client'
import { Dropdown } from '../Dropdown'
import { ProfileMcpsPicker } from '../mcps/ProfileMcpsPicker'
import { ProfileSharedEnvEditor, fromSharedVarRows } from '../resource-env/ProfileSharedEnvEditor'
import { ProfileSkillsPicker } from '../skills/ProfileSkillsPicker'
import type { DraftResource, DraftSnapshot } from './draft-resource'
import { mcpPayload, skillPayload, useEnvironmentDrafts } from './use-environment-drafts'

interface Props {
  profileName: string
  cloneDir?: string
  onToast: (message: string, error?: boolean) => void
  onReload: () => Promise<void>
  onSetBusy: (name: string, label: string | null) => void
  onMarkPendingRestart: (names: string[], reason: string) => void
  onTemplateApplied: () => void
}

function ReadState<T>({
  label,
  state,
  store,
  busy,
}: {
  label: string
  state: DraftSnapshot<T>
  store: DraftResource<T>
  busy: boolean
}) {
  return (
    <div style={{ marginBottom: 10 }} aria-live="polite">
      {state.loading ? <p className="hint">正在读取{label}…</p> : null}
      {state.error ? (
        <div role="alert" className="hint">
          读取{label}失败：{state.error}。已保留现有内容，重新读取成功前不能保存。
          <button
            type="button"
            className="sm"
            disabled={busy || state.loading}
            onClick={() => void store.reload()}
          >
            重试读取{label}
          </button>
        </div>
      ) : null}
      {state.changedOnServer ? (
        <div role="alert" className="hint">
          {label}在服务端已更新，本区草稿已保留。请核对后重新读取，再保存。
          <button
            type="button"
            className="sm"
            disabled={busy || state.loading}
            onClick={() => void store.reload(true)}
          >
            放弃本区草稿并重新读取
          </button>
        </div>
      ) : state.dirty ? (
        <div className="hint">{label}有未保存修改。</div>
      ) : null}
    </div>
  )
}

const toggleSecret = (current: Record<string, string[]>, id: string, key: string, clear: boolean) => ({
  ...current,
  [id]: clear
    ? [...new Set([...(current[id] ?? []), key])]
    : (current[id] ?? []).filter((item) => item !== key),
})

/** 技能、MCP、共享变量独立读取和保存，避免互相覆盖未保存输入。 */
export function ProfileEnvironmentSettings({
  profileName,
  cloneDir,
  onToast,
  onReload,
  onSetBusy,
  onMarkPendingRestart,
  onTemplateApplied,
}: Props) {
  const { stores, skills, mcps, shared } = useEnvironmentDrafts(profileName)
  const [busy, setBusy] = useState('')
  const operation = useRef(false)
  const mounted = useRef(true)
  const [templates, setTemplates] = useState<WorkflowTemplate[]>([])
  const [templateError, setTemplateError] = useState('')
  const [templateSelection, setTemplateSelection] = useState<string | null>(null)
  const [applySkills, setApplySkills] = useState(true)
  const [applyMcps, setApplyMcps] = useState(true)
  const templateFieldId = useId()
  const templateId = templateSelection ?? skills.value.templateId ?? ''
  const executorPending = skills.loaded && skills.value.executorType !== skills.saved?.executorType
  const sharedReady = stores.shared.canSave && !shared.dirty
  const canSaveSkills = stores.skills.canSave && sharedReady
  const canSaveMcps = stores.mcps.canSave && sharedReady && !executorPending
  const canApply = canSaveSkills && canSaveMcps && !skills.dirty && !mcps.dirty
  const editBlocked = Boolean(busy)

  useEffect(() => {
    mounted.current = true
    let active = true
    client
      .templates()
      .then((result) => {
        if (active) setTemplates(result.templates)
      })
      .catch((error) => {
        if (active) setTemplateError(error instanceof Error ? error.message : String(error))
      })
    return () => {
      active = false
      mounted.current = false
    }
  }, [profileName])

  const run = async (name: string, label: string, action: () => Promise<void>) => {
    if (operation.current) return
    operation.current = true
    setBusy(name)
    onSetBusy(profileName, label)
    try {
      await action()
    } catch (error) {
      if (mounted.current) onToast(error instanceof Error ? error.message : String(error), true)
    } finally {
      operation.current = false
      onSetBusy(profileName, null)
      if (mounted.current) setBusy('')
    }
  }

  const refreshOverview = async () => {
    if (!mounted.current) return
    try {
      await onReload()
    } catch {
      onToast('配置已保存，项目状态刷新失败，可稍后刷新查看。', true)
    }
  }

  const saveSkills = () => {
    if (!canSaveSkills) return
    const submitted = skills.value
    void run('skills', '保存技能与环境变量', async () => {
      const result = await client.saveProfileSkills(profileName, skillPayload(submitted))
      if (!mounted.current) return
      stores.skills.markSaved(submitted)
      const read = await stores.skills.reload()
      if (!mounted.current) return
      const suffix = result.restarted ? '，已请求服务重启' : ''
      const skipped = result.skippedRepoLinks.length
        ? `（已跳过仓库同名冲突：${result.skippedRepoLinks.join('、')}）`
        : ''
      onToast(
        read
          ? `已保存 ${result.skills.length} 个技能配置${suffix}${skipped}`
          : '技能配置已保存，但回读失败，请重试读取。',
        !read,
      )
      await refreshOverview()
    })
  }

  const saveMcps = () => {
    if (!canSaveMcps) return
    const submitted = mcps.value
    void run('mcps', '保存 MCP 配置', async () => {
      const result = await client.saveProfileMcps(profileName, mcpPayload(submitted))
      if (!mounted.current) return
      stores.mcps.markSaved(submitted)
      const read = await stores.mcps.reload()
      if (!mounted.current) return
      const suffix = result.restarted ? '，已请求服务重启' : ''
      const skipped = result.skippedRepoMcpLink ? '（仓库已有 .mcp.json，已保留原文件）' : ''
      onToast(
        read
          ? `已保存 ${result.mcps.length} 个 MCP 服务配置${suffix}${skipped}`
          : 'MCP 配置已保存，但回读失败，请重试读取。',
        !read,
      )
      await refreshOverview()
    })
  }

  const saveShared = () => {
    if (!stores.shared.canSave) return
    const submitted = shared.value
    void run('shared', '保存共享变量', async () => {
      const result = await client.saveProfileSharedEnv(profileName, {
        sharedEnv: fromSharedVarRows(submitted),
      })
      if (!mounted.current) return
      stores.shared.markSaved(submitted)
      const read = await stores.shared.reload()
      if (!mounted.current) return
      onToast(
        read
          ? `已保存 ${result.sharedEnv.length} 个共享变量${result.restarted ? '，已请求服务重启' : ''}`
          : '共享变量已保存，但回读失败，请重试读取。',
        !read,
      )
      await refreshOverview()
    })
  }

  const applyTemplate = () => {
    if (!templateId || !canApply) return
    void run('template', '应用模板', async () => {
      const result = await client.applyProfileTemplate(profileName, {
        templateId,
        applySkills,
        applyMcps,
      })
      if (!mounted.current) return
      if (result.needRestart) onMarkPendingRestart([profileName], '模板已更新 MCP 配置')
      onTemplateApplied()
      const loaded = await Promise.all([
        stores.skills.reload(true),
        stores.mcps.reload(true),
        stores.shared.reload(true),
      ])
      if (!mounted.current) return
      onToast(
        `模板已应用（基准分支=${result.baseBranch}，reviewGate=${result.reviewGate}${result.deliveryApplied ? '，已同步交付提示词' : ''}${result.needRestart ? '；请重启服务生效' : ''}）${loaded.every(Boolean) ? '' : '；部分配置回读失败，请重试读取。'}`,
        !loaded.every(Boolean),
      )
      await refreshOverview()
    })
  }

  return (
    <div className="card">
      <h2>工作流模板、技能与环境变量</h2>
      <p className="muted" style={{ margin: '0 0 12px' }}>
        挂载统一技能库中的技能到本项目，并分别保存技能、MCP
        和共享变量。先保存共享变量，再保存引用它的配置。
      </p>
      <fieldset disabled={editBlocked} style={{ border: 0, padding: 0, margin: '0 0 14px', minWidth: 0 }}>
        <div className="form-2col">
          <div className="field">
            <label htmlFor={templateFieldId}>应用工作流模板（可选）</label>
            <Dropdown
              id={templateFieldId}
              value={templateId}
              options={[
                { value: '', label: '选择模板…' },
                ...templates.map(({ id, name, workflow, executorDefaults }) => ({
                  value: id,
                  label: name,
                  sub: `${workflow.baseBranch || '默认分支'} / ${workflow.branchPrefix}${executorDefaults.reviewGate ? ' · Review Gate' : ''}`,
                })),
              ]}
              placeholder={templateId || '选择模板…'}
              searchable={templates.length > 6}
              onChange={setTemplateSelection}
            />
            {templateError ? (
              <div className="hint" role="alert">
                读取模板失败：{templateError}
              </div>
            ) : null}
          </div>
          <div className="field">
            <label>应用操作</label>
            <div className="row" style={{ gap: 10 }}>
              <button type="button" disabled={!templateId || !canApply} onClick={applyTemplate}>
                {busy === 'template' ? '应用中…' : '应用模板规则'}
              </button>
              <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12.5 }}>
                <input
                  type="checkbox"
                  checked={applySkills}
                  onChange={(event) => setApplySkills(event.target.checked)}
                  style={{ width: 'auto' }}
                />
                同时挂载模板推荐技能
              </label>
              <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12.5 }}>
                <input
                  type="checkbox"
                  checked={applyMcps}
                  onChange={(event) => setApplyMcps(event.target.checked)}
                  style={{ width: 'auto' }}
                />
                同时挂载模板推荐 MCP
              </label>
            </div>
            {skills.dirty || mcps.dirty || shared.dirty ? (
              <div className="hint">应用模板前请先保存各区草稿，避免模板覆盖未保存内容。</div>
            ) : null}
          </div>
        </div>
      </fieldset>

      <ReadState label="共享变量" state={shared} store={stores.shared} busy={editBlocked} />
      <fieldset
        disabled={editBlocked || !shared.loaded || shared.loading}
        style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
      >
        <ProfileSharedEnvEditor
          vars={shared.value}
          onChange={(next) => stores.shared.edit(next)}
          referencedKeys={
            new Set([
              ...skills.value.skills.flatMap((id) => Object.values(skills.value.skillEnvRefs[id] ?? {})),
              ...mcps.value.mcps.flatMap((id) => Object.values(mcps.value.mcpEnvRefs[id] ?? {})),
            ])
          }
        />
        <button type="button" className="sm primary" disabled={!stores.shared.canSave} onClick={saveShared}>
          {busy === 'shared' ? '保存中…' : '保存共享变量'}
        </button>
      </fieldset>

      <div style={{ marginTop: 18 }}>
        <ReadState label="技能配置" state={skills} store={stores.skills} busy={editBlocked} />
        <fieldset
          disabled={editBlocked || !skills.loaded || skills.loading || !shared.loaded}
          style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
        >
          <ProfileSkillsPicker
            profileName={profileName}
            cloneDir={cloneDir}
            availableSkills={skills.value.availableSkills}
            selectedSkills={skills.value.skills}
            onChangeSkills={(next) => stores.skills.edit((value) => ({ ...value, skills: next }))}
            skillEnv={skills.value.skillEnv.values}
            onChangeSkillEnv={(next) =>
              stores.skills.edit((value) => ({ ...value, skillEnv: { ...value.skillEnv, values: next } }))
            }
            skillEnvRefs={skills.value.skillEnvRefs}
            onChangeSkillEnvRefs={(next) => stores.skills.edit((value) => ({ ...value, skillEnvRefs: next }))}
            sharedVars={shared.value}
            configuredSecrets={skills.value.skillEnv.configuredSecrets}
            clearSecrets={skills.value.clearSecrets}
            onToggleClearSecret={(id, key, clear) =>
              stores.skills.edit((value) => ({
                ...value,
                clearSecrets: toggleSecret(value.clearSecrets, id, key, clear),
              }))
            }
            skipConflictIds={skills.value.skipConflictIds}
            onChangeSkipConflictIds={(next) =>
              stores.skills.edit((value) => ({ ...value, skipConflictIds: next }))
            }
            executorType={skills.value.executorType}
            onChangeExecutorType={(next) => stores.skills.edit((value) => ({ ...value, executorType: next }))}
          />
          {shared.dirty ? <p className="hint">共享变量有未保存修改，请先保存共享变量。</p> : null}
          <button type="button" className="primary" disabled={!canSaveSkills} onClick={saveSkills}>
            {busy === 'skills' ? '保存中…' : '保存技能与环境变量'}
          </button>
        </fieldset>
      </div>

      <div style={{ marginTop: 18, paddingTop: 16, borderTop: '1px solid var(--dsw-alias-border-l2)' }}>
        <h3 style={{ margin: '0 0 10px', fontSize: 13.5 }}>MCP 服务与变量隔离</h3>
        <ReadState label="MCP 配置" state={mcps} store={stores.mcps} busy={editBlocked} />
        <fieldset
          disabled={editBlocked || !mcps.loaded || mcps.loading || !shared.loaded}
          style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
        >
          <ProfileMcpsPicker
            profileName={profileName}
            availableMcps={mcps.value.availableMcps}
            selectedMcps={mcps.value.mcps}
            onChangeMcps={(next) => stores.mcps.edit((value) => ({ ...value, mcps: next }))}
            mcpEnv={mcps.value.mcpEnv.values}
            onChangeMcpEnv={(next) =>
              stores.mcps.edit((value) => ({ ...value, mcpEnv: { ...value.mcpEnv, values: next } }))
            }
            mcpEnvRefs={mcps.value.mcpEnvRefs}
            onChangeMcpEnvRefs={(next) => stores.mcps.edit((value) => ({ ...value, mcpEnvRefs: next }))}
            sharedVars={shared.value}
            configuredSecrets={mcps.value.mcpEnv.configuredSecrets}
            clearSecrets={mcps.value.clearSecrets}
            onToggleClearSecret={(id, key, clear) =>
              stores.mcps.edit((value) => ({
                ...value,
                clearSecrets: toggleSecret(value.clearSecrets, id, key, clear),
              }))
            }
          />
          {shared.dirty ? <p className="hint">共享变量有未保存修改，请先保存共享变量。</p> : null}
          {executorPending ? (
            <p className="hint">挂载方式有未保存修改，请先保存技能配置，再保存 MCP。</p>
          ) : null}
          <button type="button" className="primary" disabled={!canSaveMcps} onClick={saveMcps}>
            {busy === 'mcps' ? '保存中…' : '保存 MCP 配置'}
          </button>
        </fieldset>
      </div>
    </div>
  )
}
