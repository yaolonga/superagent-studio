import { useEffect, useState } from 'react'
import { client, copyToClipboard } from '../api/client'
import { Dropdown } from '../components/Dropdown'

interface ProfileLogsPageProps {
  profileName: string
  onToast: (msg: string, err?: boolean) => void
}

export function ProfileLogsPage({ profileName, onToast }: ProfileLogsPageProps) {
  const [files, setFiles] = useState<string[]>([])
  const [file, setFile] = useState('')
  const [raw, setRaw] = useState('加载中…')
  const [filter, setFilter] = useState('')
  const [errorsOnly, setErrorsOnly] = useState(false)
  const [autoRefresh, setAutoRefresh] = useState(false)

  const loadLogs = async (targetFile = file) => {
    try {
      const res = await client.profileLogs(profileName, targetFile || undefined)
      setRaw(res.tail || '（空）')
      setFiles(res.files ?? [])
      if (res.file) setFile(res.file)
    } catch (error: any) {
      setRaw(String(error.message))
    }
  }

  useEffect(() => {
    setFile('')
    loadLogs('')
  }, [profileName])

  useEffect(() => {
    if (!autoRefresh) return
    const id = window.setInterval(() => loadLogs(file), 3000)
    return () => clearInterval(id)
  }, [autoRefresh, file, profileName])

  let lines = raw.split('\n')
  if (errorsOnly) {
    lines = lines.filter((line) =>
      /error|fail|exception|warn|20140|230027|99991663|invalid_client|errno/i.test(line),
    )
  }
  const needle = filter.trim().toLowerCase()
  if (needle) lines = lines.filter((line) => line.toLowerCase().includes(needle))
  const display = lines.join('\n') || '（没有匹配的日志行）'

  return (
    <div className="card">
      <div className="row" style={{ marginBottom: 10 }}>
        <h2 style={{ margin: 0 }}>启动日志</h2>
        <div style={{ width: 280, maxWidth: '100%' }}>
          <Dropdown
            aria-label="日志文件"
            value={file}
            options={files.map((f) => ({ value: f, label: f }))}
            placeholder="最新日志"
            onChange={(f) => {
              setFile(f)
              loadLogs(f)
            }}
          />
        </div>
        <input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="筛选关键词"
          style={{ width: 160 }}
        />
        <button
          type="button"
          className={`toggle${errorsOnly ? ' active' : ''}`}
          onClick={() => setErrorsOnly((v) => !v)}
        >
          仅看错误
        </button>
        <button
          type="button"
          className={`toggle${autoRefresh ? ' active' : ''}`}
          onClick={() => setAutoRefresh((v) => !v)}
        >
          自动刷新 (3s)
        </button>
        <span style={{ flex: 1 }} />
        <button
          type="button"
          onClick={async () => {
            await copyToClipboard(display)
            onToast('已复制日志')
          }}
        >
          复制
        </button>
        <button type="button" onClick={() => loadLogs(file)}>
          刷新
        </button>
      </div>
      <pre>{display}</pre>
    </div>
  )
}
