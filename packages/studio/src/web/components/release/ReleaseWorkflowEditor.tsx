import {
  type ReleaseWorkflow,
  normalizeReleaseWorkflow,
  renderReleaseWorkflow,
} from '@shared/release-workflow'
import { useId } from 'react'
import { Dropdown } from '../Dropdown'

interface ReleaseWorkflowEditorProps {
  value: ReleaseWorkflow
  onChange: (value: ReleaseWorkflow) => void
  disabled?: boolean
  previewText?: string
  previewLabel?: string
}

/** 编辑时允许命令间有空行，保存与预览使用同一份服务端契约。 */
export function normalizeReleaseWorkflowDraft(value: ReleaseWorkflow): ReleaseWorkflow {
  return normalizeReleaseWorkflow({
    ...value,
    checkCommands: value.checkCommands.filter((command) => command.trim()),
  })
}

export function ReleaseWorkflowEditor({
  value,
  onChange,
  disabled = false,
  previewText,
  previewLabel = '发布规则正文预览',
}: ReleaseWorkflowEditorProps) {
  const id = useId()
  let error = ''
  let preview = ''
  try {
    preview = renderReleaseWorkflow(normalizeReleaseWorkflowDraft(value))
  } catch (err) {
    error = err instanceof Error ? err.message : String(err)
  }
  const update = <K extends keyof ReleaseWorkflow>(key: K, next: ReleaseWorkflow[K]) =>
    onChange({ ...value, [key]: next })

  return (
    <div>
      <fieldset disabled={disabled} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13 }}>
          <input
            type="checkbox"
            checked={value.enabled}
            onChange={(event) => update('enabled', event.target.checked)}
            style={{ width: 'auto' }}
          />
          启用发布流程规则
        </label>
        <p className="hint" style={{ marginBottom: 14 }}>
          规则用于明确的发布请求，通过现有交付提示词生效，沿用现有执行与审批机制。
        </p>

        <fieldset
          disabled={!value.enabled}
          className="form-2col"
          style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
        >
          <div className="field">
            <label htmlFor={`${id}-development`}>开发分支</label>
            <input
              id={`${id}-development`}
              value={value.developmentBranch}
              onChange={(event) => update('developmentBranch', event.target.value)}
              placeholder="dev"
            />
          </div>
          <div className="field">
            <label htmlFor={`${id}-release`}>发布分支</label>
            <input
              id={`${id}-release`}
              value={value.releaseBranch}
              onChange={(event) => update('releaseBranch', event.target.value)}
              placeholder="master"
            />
          </div>
          <div className="field">
            <label htmlFor={`${id}-version`}>版本号来源</label>
            <Dropdown
              id={`${id}-version`}
              value={value.versionStrategy}
              options={[
                { value: 'explicit', label: '由发布请求明确指定' },
                { value: 'patch', label: '未指定时提出补丁版本候选' },
              ]}
              onChange={(next) => update('versionStrategy', next as ReleaseWorkflow['versionStrategy'])}
            />
          </div>
          <div className="field">
            <label htmlFor={`${id}-merge`}>发布合并方式</label>
            <Dropdown
              id={`${id}-merge`}
              value={value.mergeMode}
              options={[
                { value: 'pull-request', label: '创建独立发布 PR' },
                { value: 'manual', label: '准备说明，由人类手工合并' },
              ]}
              onChange={(next) => update('mergeMode', next as ReleaseWorkflow['mergeMode'])}
            />
          </div>
          <div className="field">
            <label htmlFor={`${id}-tag`}>Tag 格式</label>
            <input
              id={`${id}-tag`}
              value={value.tagPattern}
              onChange={(event) => update('tagPattern', event.target.value)}
              placeholder="v{version}"
            />
            <div className="hint">必须包含一个 {'{version}'}，例如 v1.2.3。</div>
          </div>
          <div className="field">
            <label htmlFor={`${id}-history`}>历史版本分支格式</label>
            <input
              id={`${id}-history`}
              value={value.historyBranchPattern}
              onChange={(event) => update('historyBranchPattern', event.target.value)}
              placeholder="history/{version}"
            />
            <div className="hint">必须包含一个 {'{version}'}，例如 history/1.2.3。</div>
          </div>
          <div className="field span-2">
            <label htmlFor={`${id}-checks`}>发布前检查命令（每行一条，最多 20 条）</label>
            <textarea
              id={`${id}-checks`}
              className="mono"
              rows={4}
              value={value.checkCommands.join('\n')}
              onChange={(event) => update('checkCommands', event.target.value.split(/\r?\n/))}
              placeholder={'npm run typecheck\nnpm test\nnpm run build'}
              style={{ width: '100%', resize: 'vertical' }}
            />
            <div className="hint">留空时仍按项目现有要求验证；保存配置不会执行这些命令。</div>
          </div>
          <div className="field span-2" style={{ display: 'flex', gap: '10px 20px', flexWrap: 'wrap' }}>
            {(
              [
                ['requireConfirmation', '提示在合并、推送发布引用或创建 Release 前取得人类确认'],
                ['createRelease', '创建平台 Release（发布记录）'],
                ['createHistoryBranch', '发布后创建历史版本分支'],
              ] as const
            ).map(([key, label]) => (
              <label key={key} style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12.5 }}>
                <input
                  type="checkbox"
                  checked={value[key]}
                  onChange={(event) => update(key, event.target.checked)}
                  style={{ width: 'auto' }}
                />
                {label}
              </label>
            ))}
          </div>
        </fieldset>
      </fieldset>

      {error ? (
        <div className="banner" role="alert" style={{ marginTop: 14 }}>
          {error}
        </div>
      ) : null}
      <details style={{ marginTop: 14 }}>
        <summary style={{ cursor: 'pointer', fontSize: 13 }}>{previewLabel}</summary>
        <pre
          className="mono"
          style={{
            whiteSpace: 'pre-wrap',
            overflowWrap: 'anywhere',
            maxHeight: 360,
            overflow: 'auto',
            padding: 12,
            fontSize: 12,
            lineHeight: 1.7,
            borderRadius: 8,
            border: '1px solid var(--dsw-alias-border-l2)',
            background: 'var(--dsw-alias-bg-layer-2)',
          }}
        >
          {error
            ? '请先修正配置后查看正文。'
            : (previewText ?? preview) || '发布规则已关闭，不注入发布流程正文。'}
        </pre>
      </details>
    </div>
  )
}
