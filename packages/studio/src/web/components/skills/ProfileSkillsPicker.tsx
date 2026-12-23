import type { ExecutorKind, ProfileExecutorOption, ProfileSharedVar, SkillBindingConflict, SkillSummary } from '@shared/types'
import { useEffect, useState } from 'react'
import { client } from '../../api/client'
import { Dropdown, type DropdownOption } from '../Dropdown'
import { AgentStrategyIcon } from '../agent-icons'
import { EnvFieldInput } from '../resource-env/EnvFieldInput'

interface ProfileSkillsPickerProps {
  profileName?: string
  cloneDir?: string
  availableSkills: SkillSummary[]
  selectedSkills: string[]
  onChangeSkills: (next: string[]) => void
  skillEnv: Record<string, Record<string, string>>
  onChangeSkillEnv: (next: Record<string, Record<string, string>>) => void
  skillEnvRefs?: Record<string, Record<string, string>>
  onChangeSkillEnvRefs?: (next: Record<string, Record<string, string>>) => void
  sharedVars?: ProfileSharedVar[]
  configuredSecrets?: Record<string, string[]>
  clearSecrets?: Record<string, string[]>
  onToggleClearSecret?: (skillId: string, key: string, clear: boolean) => void
  skipConflictIds: string[]
  onChangeSkipConflictIds: (next: string[]) => void
  executorType: ExecutorKind
  onChangeExecutorType: (next: ExecutorKind) => void
}

export function ProfileSkillsPicker({
  profileName,
  cloneDir,
  availableSkills,
  selectedSkills,
  onChangeSkills,
  skillEnv,
  onChangeSkillEnv,
  skillEnvRefs,
  onChangeSkillEnvRefs,
  sharedVars,
  configuredSecrets,
  clearSecrets,
  onToggleClearSecret,
  skipConflictIds,
  onChangeSkipConflictIds,
  executorType,
  onChangeExecutorType,
}: ProfileSkillsPickerProps) {
  const [conflicts, setConflicts] = useState<SkillBindingConflict[]>([])
  const [checking, setChecking] = useState(false)
  const [executors, setExecutors] = useState<ProfileExecutorOption[]>([])
  const [executorError, setExecutorError] = useState(false)

  useEffect(() => {
    let current = true
    client.profileExecutors().then(({ executors }) => {
      if (current) setExecutors(executors)
    }).catch(() => { if (current) setExecutorError(true) })
    return () => { current = false }
  }, [])

  useEffect(() => {
    if (!selectedSkills.length) {
      setConflicts([])
      return
    }
    let cancelled = false
    setChecking(true)
    client
      .checkSkillConflicts({
        profileName,
        skills: selectedSkills,
        // 已有项目以服务端保存的仓库为准，避免父页面迟到的详情影响切项目后的检查。
        ...(!profileName && cloneDir ? { cloneDir } : {}),
      })
      .then((res) => {
        if (!cancelled) setConflicts(res.conflicts)
      })
      .catch(() => {
        if (!cancelled) setConflicts([])
      })
      .finally(() => {
        if (!cancelled) setChecking(false)
      })
    return () => {
      cancelled = true
    }
  }, [profileName, cloneDir, selectedSkills])

  const selectedMeta = availableSkills.filter((s) => selectedSkills.includes(s.id))
  const conflictsBySkill = new Map<string, SkillBindingConflict[]>()
  for (const c of conflicts) {
    const arr = conflictsBySkill.get(c.skillId) ?? []
    arr.push(c)
    conflictsBySkill.set(c.skillId, arr)
  }

  const updateEnvVal = (skillId: string, key: string, value: string) => {
    onChangeSkillEnv({
      ...skillEnv,
      [skillId]: {
        ...(skillEnv[skillId] ?? {}),
        [key]: value,
      },
    })
  }

  const updateEnvRef = (skillId: string, key: string, sharedKey: string | undefined) => {
    if (!onChangeSkillEnvRefs) return
    const nextGroup = { ...(skillEnvRefs?.[skillId] ?? {}) }
    if (sharedKey) nextGroup[key] = sharedKey
    else delete nextGroup[key]
    const nextRefs = { ...(skillEnvRefs ?? {}) }
    if (Object.keys(nextGroup).length) nextRefs[skillId] = nextGroup
    else delete nextRefs[skillId]
    onChangeSkillEnvRefs(nextRefs)
  }

  const pickerPrefix = profileName ? `p-${profileName}` : 'new'
  const executorOptions: DropdownOption[] = executors.map(({ id, name, skillDirectory }) => ({
    value: id,
    label: name,
    sub: `${skillDirectory}/`,
    icon: <AgentStrategyIcon id={id} size={18} />,
  }))
  if (!executorOptions.some((option) => option.value === executorType)) {
    executorOptions.unshift({
      value: executorType,
      label: executorType === 'dsh' ? '内置 DSH' : executorType,
      icon: <AgentStrategyIcon id={executorType} size={18} />,
      disabled: true,
    })
  }

  return (
    <div>
      <div className="form-2col" style={{ marginBottom: 12 }}>
        <div className="field">
          <label htmlFor={`${pickerPrefix}-executor-type`}>
            {profileName ? '技能与 MCP 挂载方式' : '初始默认执行器'}
          </label>
          <Dropdown
            id={`${pickerPrefix}-executor-type`}
            value={executorType}
            options={executorOptions}
            disabled={!executors.length}
            searchable={executors.length > 6}
            searchPlaceholder="搜索执行器或技能目录…"
            onChange={onChangeExecutorType}
          />
          {executorError && <span className="hint">执行器选项读取失败，请刷新重试。</span>}
          <span className="hint">
            {profileName
              ? '此处仅配置工作区挂载。要修改派工，请在插件的「工单执行智能体」中设置路由。'
              : '本机指运行插件的环境。创建后可在插件的「工单执行智能体」中设置远端目标和路由规则。'}
          </span>
        </div>
        <div className="field">
          <label htmlFor={`${pickerPrefix}-skills-status`}>统一技能库状态</label>
          <input
            id={`${pickerPrefix}-skills-status`}
            disabled
            value={
              checking
                ? '正在检测仓库与全局目录冲突…'
                : conflicts.length
                  ? `发现 ${conflicts.length} 处同名冲突，请在下方确认处理`
                  : `已选 ${selectedSkills.length} / ${availableSkills.length} 个技能（无冲突）`
            }
          />
        </div>
      </div>

      {availableSkills.length === 0 ? (
        <div className="hint">
          统一技能库暂无技能；可先前往左侧 <a href="#/g/skills">「技能库」</a> 上传 .zip/.skill 或创建技能。
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {availableSkills.map((skill) => {
            const checked = selectedSkills.includes(skill.id)
            const skillConflicts = checked ? (conflictsBySkill.get(skill.id) ?? []) : []
            const isSkipped = skipConflictIds.includes(skill.id)
            return (
              <div
                key={skill.id}
                style={{
                  border: '1px solid var(--dsw-alias-border-l2)',
                  borderRadius: 10,
                  padding: '10px 12px',
                  background: checked ? 'var(--dsw-alias-bg-layer-2)' : 'transparent',
                }}
              >
                <label style={{ display: 'flex', gap: 8, alignItems: 'center', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={checked}
                    style={{ width: 'auto' }}
                    onChange={(e) => {
                      if (e.target.checked) {
                        onChangeSkills([...new Set([...selectedSkills, skill.id])])
                      } else {
                        onChangeSkills(selectedSkills.filter((id) => id !== skill.id))
                        onChangeSkipConflictIds(skipConflictIds.filter((id) => id !== skill.id))
                      }
                    }}
                  />
                  <b style={{ fontSize: 13 }}>{skill.name}</b>
                  <span className="tag mono">{skill.id}</span>
                  {skill.env.length ? <span className="tag">{skill.env.length} 参数</span> : null}
                  {skill.hasScripts ? <span className="tag ok">scripts/</span> : null}
                  <span className="muted" style={{ fontSize: 12, marginLeft: 4 }}>
                    {skill.description}
                  </span>
                </label>

                {skillConflicts.length > 0 ? (
                  <div
                    className="banner warn"
                    style={{ marginTop: 8, flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}
                  >
                    <div>
                      <b>同名技能冲突：</b>
                      {skillConflicts.map((c) => c.detail).join('；')}
                    </div>
                    <div className="row" style={{ gap: 8 }}>
                      <button
                        type="button"
                        className={`sm ${isSkipped ? 'primary' : ''}`}
                        onClick={() => {
                          onChangeSkipConflictIds(
                            isSkipped
                              ? skipConflictIds.filter((id) => id !== skill.id)
                              : [...new Set([...skipConflictIds, skill.id])],
                          )
                        }}
                      >
                        {isSkipped ? '✓ 已设为跳过仓库软链（保留仓库版本）' : '跳过挂载（保留仓库自带版本）'}
                      </button>
                      <button
                        type="button"
                        className="sm"
                        onClick={() => {
                          onChangeSkills(selectedSkills.filter((id) => id !== skill.id))
                          onChangeSkipConflictIds(skipConflictIds.filter((id) => id !== skill.id))
                        }}
                      >
                        取消勾选该技能
                      </button>
                    </div>
                  </div>
                ) : null}

                {checked && skill.env.length > 0 ? (
                  <div
                    className="form-2col"
                    style={{
                      marginTop: 10,
                      paddingTop: 10,
                      borderTop: '1px solid var(--dsw-alias-border-l2)',
                    }}
                  >
                    {skill.env.map((field) => (
                      <EnvFieldInput
                        key={field.key}
                        id={`${pickerPrefix}-env-${skill.id}-${field.key}`}
                        field={field}
                        value={skillEnv[skill.id]?.[field.key] ?? ''}
                        sharedVars={sharedVars}
                        sharedRef={skillEnvRefs?.[skill.id]?.[field.key]}
                        onChangeSharedRef={
                          onChangeSkillEnvRefs
                            ? (sharedKey) => updateEnvRef(skill.id, field.key, sharedKey)
                            : undefined
                        }
                        isConfiguredSecret={
                          field.type === 'secret' &&
                          (configuredSecrets?.[skill.id]?.includes(field.key) ?? false)
                        }
                        isCleared={
                          field.type === 'secret' && (clearSecrets?.[skill.id]?.includes(field.key) ?? false)
                        }
                        onToggleClearSecret={
                          onToggleClearSecret
                            ? (clear) => onToggleClearSecret(skill.id, field.key, clear)
                            : undefined
                        }
                        onChange={(next) => updateEnvVal(skill.id, field.key, next)}
                      />
                    ))}
                  </div>
                ) : null}
              </div>
            )
          })}
        </div>
      )}

      {selectedMeta.some((s) => s.env.length > 0) ? (
        <div className="hint" style={{ marginTop: 10 }}>
          环境变量与秘钥仅写入对应项目的受控文件 <code>skills.env</code>（权限 0600），不同项目
          互不串用、绝不写入 Git 仓库。
        </div>
      ) : null}
    </div>
  )
}
