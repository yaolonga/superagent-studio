// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { PanelProvider } from '../src/client/provider.tsx'
import { MarkdownLite } from '../src/client/widgets.tsx'

function render(markdown: string) {
  return renderToStaticMarkup(
    <PanelProvider t={((key: string) => key) as never}>
      <MarkdownLite text={markdown} />
    </PanelProvider>,
  )
}

it('renders GFM blocks safely via react-markdown', () => {
  const html = render([
    '# 标题',
    '',
    '> 引用内容',
    '',
    '~~删除~~ 与 **加粗** 和 *斜体* 及 `inline`',
    '',
    '- [x] 已完成',
    '- [ ] 未完成',
    '',
    '```ts',
    'const ok = true',
    '```',
    '',
    '| 列A | 列B |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    '---',
    '',
    '[安全](https://example.com/ok) [危险](javascript:alert(1)) <script>alert(1)</script>',
  ].join('\n'))

  expect(html).toContain('<h1>标题</h1>')
  expect(html).toContain('class="dt-md-quote"')
  expect(html).toContain('<del>删除</del>')
  expect(html).toContain('<strong>加粗</strong>')
  expect(html).toContain('<em>斜体</em>')
  expect(html).toContain('<code class="dt-code">inline</code>')
  expect(html).toContain('type="checkbox"')
  expect(html).toContain('class="dt-md-pre"')
  expect(html).toContain('class="dt-md-table"')
  expect(html).toContain('<hr class="dt-md-hr"')
  expect(html).toContain('href="https://example.com/ok"')
  expect(html).not.toContain('javascript:')
  expect(html).not.toContain('<script')
})
