/** 资源界面的独立展示职责。 */
import type { SkillsState } from './use-skills'

export function SkillUploadConflict({ state }: { state: SkillsState }) {
  const { fileRef, uploading, conflictModal, setConflictModal, handleUploadFile } = state
  return (
    <>
      {conflictModal ? (
        <div className="modal open">
          <div className="modal-card" style={{ maxWidth: 520 }}>
            <div className="modal-head">
              <h3>技能入库冲突</h3>
              <span className="spacer" />
              <button
                type="button"
                className="icon-btn"
                title="关闭"
                aria-label="关闭"
                onClick={() => {
                  setConflictModal(null)
                  if (fileRef.current) fileRef.current.value = ''
                }}
              >
                ✕
              </button>
            </div>
            <div className="modal-body">
              <p className="muted" style={{ margin: 0 }}>
                {conflictModal.conflict.message}
              </p>
              {conflictModal.conflict.usedBy.length ? (
                <div className="banner warn">
                  已绑定 Profile：{conflictModal.conflict.usedBy.join('、')}
                  （选择「覆盖更新」后会立即同步到这些 Profile）
                </div>
              ) : null}
              <div className="field">
                <label htmlFor="skill-rename-id">若选择「重命名导入」，新的技能 ID：</label>
                <input
                  id="skill-rename-id"
                  value={conflictModal.renameId}
                  onChange={(e) =>
                    setConflictModal((prev) => (prev ? { ...prev, renameId: e.target.value } : null))
                  }
                />
              </div>
            </div>
            <div className="modal-foot">
              <button
                type="button"
                onClick={() => {
                  setConflictModal(null)
                  if (fileRef.current) fileRef.current.value = ''
                }}
              >
                取消
              </button>
              <button
                type="button"
                disabled={uploading || !conflictModal.renameId.trim()}
                onClick={() =>
                  void handleUploadFile(conflictModal.file, {
                    conflictPolicy: 'rename',
                    newId: conflictModal.renameId.trim(),
                  })
                }
              >
                重命名为 {conflictModal.renameId.trim() || '新ID'} 导入
              </button>
              <button
                type="button"
                className="primary"
                disabled={uploading}
                onClick={() => void handleUploadFile(conflictModal.file, { conflictPolicy: 'overwrite' })}
              >
                覆盖更新 ({conflictModal.conflict.existingId})
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  )
}
