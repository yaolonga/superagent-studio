import { useState } from 'react'
import type { TodoItem } from '../app/activity'
import { Icon } from '../components/Icons'

export interface TodoPageProps {
  items: TodoItem[]
  coverage: string
}

export function TodoList({ items, coverage }: TodoPageProps) {
  return (
    <>
      {coverage && (
        <p className="studio-coverage" role="status">
          {coverage}
        </p>
      )}
      {items.length ? (
        <ul className="studio-todos">
          {items.map((item, i) => (
            <li key={item.href + ':' + item.label + i}>
              <a href={item.href}>
                <span className={'studio-label ' + (item.danger ? 'critical' : '')}>{item.label}</span>
                <div>
                  <strong>{item.title}</strong>
                  <small>
                    {item.project || '全局'}
                    {item.time ? ' · ' + new Date(item.time).toLocaleString() : ''}
                  </small>
                </div>
                <Icon name="caret" size={16} />
              </a>
            </li>
          ))}
        </ul>
      ) : (
        <div className="studio-empty">
          <Icon name="inbox" size={24} />
          <strong>{coverage ? '已读取的项目中暂无匹配待办' : '暂无待办'}</strong>
          <span>需要答复、审查或处理异常时，会显示在这里。</span>
        </div>
      )}
    </>
  )
}

export function TodoPage({ items, coverage }: TodoPageProps) {
  const [filter, setFilter] = useState('全部')
  const [query, setQuery] = useState('')
  const visible = items.filter(
    (item) =>
      (filter === '全部' || item.category === filter) &&
      [item.title, item.label, item.project || '全局']
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  )
  return (
    <section className="studio-page">
      <div className="studio-toolbar">
        <div className="studio-segments" aria-label="待办类型">
          {['全部', '工单', '运行', '配置'].map((label) => (
            <button
              type="button"
              key={label}
              aria-pressed={filter === label}
              onClick={() => setFilter(label)}
            >
              {label}{' '}
              <span>
                {label === '全部' ? items.length : items.filter((item) => item.category === label).length}
              </span>
            </button>
          ))}
        </div>
        <label className="studio-project-search">
          <Icon name="search" size={16} />
          <input
            type="search"
            aria-label="搜索待办"
            placeholder="搜索项目、工单或状态"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
      </div>
      <div className="studio-surface">
        <TodoList items={visible} coverage={coverage} />
      </div>
    </section>
  )
}
