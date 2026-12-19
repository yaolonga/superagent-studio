/** 资源界面的独立展示职责。 */
import type { McpsState } from './use-mcps'
import { McpDiscoveryModal } from '../../components/mcps/McpDiscoveryModal'
export function McpDialogs({ state }: { state: McpsState }) {
  const {
    importOpen,
    setImportOpen,
    importText,
    setImportText,
    importing,
    testingTarget,
    setTestingTarget,
    fileRef,
    handleImportJson,
  } = state
  return (
    <>
      {importOpen ? (
        <div className="modal open">
          <div className="modal-card wide">
            <div className="modal-head">
              <h3>导入 MCP JSON</h3>
              <span className="spacer" />
              <button type="button" className="sm" onClick={() => fileRef.current?.click()}>
                选择 .json 文件
              </button>
              <button
                type="button"
                className="icon-btn"
                title="关闭"
                aria-label="关闭"
                onClick={() => setImportOpen(false)}
              >
                ✕
              </button>
            </div>
            <div className="modal-body-scroll">
              <p className="muted" style={{ marginTop: 0, fontSize: 12.5 }}>
                支持标准 Claude / Cursor 格式（<code>{'{ "mcpServers": { ... } }'}</code>
                ）、单条定义或数组；其中的 <code>{'${VAR}'}</code> 与秘钥字段会自动提取为变量定义。
              </p>
              <textarea
                rows={12}
                style={{ width: '100%', fontFamily: 'var(--ds-font-family-code)', fontSize: 12.5 }}
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
                placeholder={`{\n  "mcpServers": {\n    "github": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-github"],\n      "env": { "GITHUB_TOKEN": "\${GITHUB_TOKEN}" }\n    }\n  }\n}`}
              />
            </div>
            <div className="modal-foot">
              <span className="spacer" />
              <button type="button" onClick={() => setImportOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="primary"
                disabled={importing}
                onClick={() => void handleImportJson()}
              >
                {importing ? '导入中…' : '解析并导入'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {testingTarget ? (
        <McpDiscoveryModal
          mcp={testingTarget.mcp}
          isDraft={testingTarget.isDraft}
          onClose={() => setTestingTarget(null)}
        />
      ) : null}
    </>
  )
}
