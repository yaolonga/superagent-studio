import type { RepositoryProvider } from '@shared/repositories'
import type { IdentityResponse, ProfileSummary } from '@shared/types'
import { useEffect, useRef, useState } from 'react'
import { client } from '../api/client'

interface Props {
  profile: ProfileSummary
  provider: RepositoryProvider
  baseUrl: string
  repo: string
  branch: string
  identities: IdentityResponse | null
  onToast: (message: string, error?: boolean) => void
  onReload: () => Promise<void>
  onSetBusy: (name: string, label: string | null) => void
}

export function RepositoryMigrationPanel({
  profile,
  provider,
  baseUrl,
  repo,
  branch,
  identities,
  onToast,
  onReload,
  onSetBusy,
}: Props) {
  const [name, setName] = useState(`${profile.name}-copy`)
  const [port, setPort] = useState(String((profile.port ?? 3080) + 1))
  const [baseBranch, setBaseBranch] = useState(branch === 'HEAD' ? '' : branch)
  const [identity, setIdentity] = useState('')
  const [copyAlias, setCopyAlias] = useState(true)
  const [copyAllow, setCopyAllow] = useState(Boolean(profile.allow))
  const [allow, setAllow] = useState(profile.allow ?? '')
  const [copyPlugins, setCopyPlugins] = useState(true)
  const [copyModel, setCopyModel] = useState(true)
  const [copyRepositoryOptions, setCopyRepositoryOptions] = useState(true)
  const [copyPolicyRules, setCopyPolicyRules] = useState(true)
  const [sourceIds, setSourceIds] = useState<string[]>([])
  const [preview, setPreview] = useState<any>(null)
  const [busy, setBusy] = useState(false)
  const timer = useRef<number | null>(null)

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
    },
    [],
  )

  const input = () => ({
    name: name.trim(),
    port: Number(port),
    repo: repo.trim(),
    branch: baseBranch.trim() || 'HEAD',
    repository: {
      provider,
      baseUrl,
      identityRef: identity || null,
    },
  })

  const runPreview = async () => {
    setBusy(true)
    try {
      setPreview(await client.previewRepositoryMigration(profile.name, input()))
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setBusy(false)
    }
  }

  const create = async () => {
    const migration = {
      from: profile.name,
      copyAlias,
      copyAllow,
      copyPlugins,
      copyModel,
      copyRepositoryOptions,
      copyPolicyRules,
      sourceIds,
    }
    setBusy(true)
    onSetBusy(profile.name, '创建独立仓库实例中…')
    try {
      const started = await client.startCreateProfile({
        ...input(),
        allow: copyAllow ? undefined : allow.trim(),
        provider: copyModel ? (profile.model?.provider ?? '') : '',
        model: copyModel ? (profile.model?.model ?? '') : '',
        migration,
      })
      const poll = async () => {
        try {
          const job = await client.readCreateJob(started.id)
          if (job.status === 'done') {
            onToast(`新 Profile ${name} 已创建，旧实例继续保留`)
            setBusy(false)
            onSetBusy(profile.name, null)
            await onReload()
            return
          }
          if (job.status === 'failed' || job.status === 'unknown') {
            onToast(job.error || '迁移创建失败，旧实例仍保留', true)
            setBusy(false)
            onSetBusy(profile.name, null)
            return
          }
        } catch {
          timer.current = window.setTimeout(poll, 3000)
          return
        }
        timer.current = window.setTimeout(poll, 1200)
      }
      timer.current = window.setTimeout(poll, 800)
    } catch (error: any) {
      onToast(error.message, true)
      setBusy(false)
      onSetBusy(profile.name, null)
    }
  }

  const conflicts = preview?.conflicts
  const blocked =
    !preview ||
    conflicts?.name ||
    conflicts?.nameFormat ||
    conflicts?.repository?.length ||
    conflicts?.port?.length ||
    conflicts?.portListening ||
    conflicts?.portRange
  const identitiesForHost = (identities?.repositories ?? []).filter(
    (item) => item.provider === 'gitea' && item.baseUrl === baseUrl,
  )

  return (
    <section className="card" aria-label="仓库迁移预览">
      <h3>迁移到独立 Profile</h3>
      <p className="muted">旧实例、clone、会话和工作区历史会保留。新实例使用独立端口和仓库 clone。</p>
      <div className="form-2col">
        <div className="field">
          <label htmlFor="migration-profile-name">新 Profile 名</label>
          <input
            id="migration-profile-name"
            value={name}
            onChange={(event) => {
              setName(event.target.value)
              setPreview(null)
            }}
          />
        </div>
        <div className="field">
          <label htmlFor="migration-profile-port">新端口</label>
          <input
            id="migration-profile-port"
            value={port}
            inputMode="numeric"
            onChange={(event) => {
              setPort(event.target.value)
              setPreview(null)
            }}
          />
        </div>
        <div className="field">
          <label htmlFor="migration-profile-branch">新仓库基线分支</label>
          <input
            id="migration-profile-branch"
            value={baseBranch}
            onChange={(event) => {
              setBaseBranch(event.target.value)
              setPreview(null)
            }}
            placeholder="留空使用 HEAD"
          />
        </div>
        {provider === 'gitea' ? (
          <div className="field span-2">
            <label htmlFor="migration-gitea-identity">Gitea 身份</label>
            <select
              id="migration-gitea-identity"
              value={identity}
              onChange={(event) => {
                setIdentity(event.target.value)
                setPreview(null)
              }}
            >
              <option value="">按站点使用默认身份</option>
              {identitiesForHost.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.login ?? item.id}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        <div className="field span-2">
          <label htmlFor="migration-profile-allow">新实例允许名单账号</label>
          <input
            id="migration-profile-allow"
            value={allow}
            disabled={copyAllow}
            onChange={(event) => setAllow(event.target.value)}
            placeholder="明确填写账号"
          />
        </div>
      </div>
      <div className="row" style={{ flexWrap: 'wrap', margin: '12px 0' }}>
        <label>
          <input
            type="checkbox"
            checked={copyAlias}
            onChange={(event) => setCopyAlias(event.target.checked)}
          />
          别名
        </label>
        <label>
          <input
            type="checkbox"
            checked={copyAllow}
            onChange={(event) => setCopyAllow(event.target.checked)}
          />
          允许名单
        </label>
        <label>
          <input
            type="checkbox"
            checked={copyPlugins}
            onChange={(event) => setCopyPlugins(event.target.checked)}
          />
          插件
        </label>
        <label>
          <input
            type="checkbox"
            checked={copyModel}
            onChange={(event) => setCopyModel(event.target.checked)}
          />
          模型
        </label>
        <label>
          <input
            type="checkbox"
            checked={copyRepositoryOptions}
            onChange={(event) => setCopyRepositoryOptions(event.target.checked)}
          />
          轮询与观察选项
        </label>
        <label>
          <input
            type="checkbox"
            checked={copyPolicyRules}
            onChange={(event) => setCopyPolicyRules(event.target.checked)}
          />
          Policy 规则
        </label>
        {(['feishu', 'dingtalk'] as const).map((id) => (
          <label key={id}>
            <input
              type="checkbox"
              checked={sourceIds.includes(id)}
              onChange={(event) =>
                setSourceIds((current) =>
                  event.target.checked ? [...current, id] : current.filter((item) => item !== id),
                )
              }
            />
            {id === 'feishu' ? '飞书配置' : '钉钉配置'}
          </label>
        ))}
      </div>
      {preview ? (
        <div className={`banner ${blocked ? 'warn' : 'info'}`}>
          <span>
            {preview.source.provider} {preview.source.baseUrl} / {preview.source.repo} →{' '}
            {preview.target.title} {preview.target.baseUrl} / {preview.target.repo}
          </span>
          {conflicts.name ? <span>Profile 名已存在</span> : null}
          {conflicts.nameFormat ? <span>Profile 名格式无效</span> : null}
          {conflicts.repository?.length ? <span>仓库已被 {conflicts.repository.join('、')} 使用</span> : null}
          {conflicts.portRange ? <span>端口须在 1024–65535 之间</span> : null}
          {conflicts.port?.length || conflicts.portListening ? <span>端口已占用</span> : null}
        </div>
      ) : null}
      <div className="row" style={{ marginTop: 12 }}>
        <button
          type="button"
          disabled={
            busy ||
            !name.trim() ||
            !repo.trim() ||
            !Number.isInteger(Number(port)) ||
            (!copyAllow && !/^[A-Za-z0-9._-]+$/.test(allow.trim()))
          }
          onClick={runPreview}
        >
          预览迁移
        </button>
        <button type="button" className="primary" disabled={busy || blocked} onClick={create}>
          {busy ? '创建中…' : '创建新实例'}
        </button>
      </div>
    </section>
  )
}
