import { describe, expect, it } from 'vitest'
import { parseStudioCliArguments } from '../../../src/server/cli-args.js'

describe('Studio CLI 参数解析', () => {
  it('无参数和显式 start 使用相同默认值', () => {
    const defaults = { command: 'start', source: 'release', open: false, printToken: false }
    expect(parseStudioCliArguments([])).toEqual(defaults)
    expect(parseStudioCliArguments(['start'])).toEqual(defaults)
  })

  it('pnpm 直接启动、后台启动与后台预检均接受转发的参数分隔符', () => {
    const options = ['--port', '3409', '--open']
    const expected = parseStudioCliArguments(options)
    expect(parseStudioCliArguments(['--', ...options])).toEqual(expected)
    expect(parseStudioCliArguments(['start', '--', ...options])).toEqual(expected)
    expect(parseStudioCliArguments(['start', '--', ...options, '--help']).command).toBe('help')
  })

  it.each([
    ['--', '--'],
    ['start', '--port', '3409', '--'],
    ['project', '--', 'status'],
    ['--', 'project', 'delete', 'example', '--yes'],
  ])('拒绝重复、错位或改变启动命令的分隔符 %s', (...argv) => {
    expect(() => parseStudioCliArguments(argv)).toThrow(/未知参数|多余的位置参数/)
  })

  it('启动参数支持短别名及带空格或单引号的值', () => {
    expect(
      parseStudioCliArguments([
        'start',
        '-p',
        '4190',
        '--host',
        '0.0.0.0',
        '-r',
        "/home/user's runtime",
        '--wsl-distro',
        'Ubuntu-22.04',
        '--open',
      ]),
    ).toMatchObject({
      command: 'start',
      port: '4190',
      host: '0.0.0.0',
      root: "/home/user's runtime",
      wslDistro: 'Ubuntu-22.04',
      open: true,
    })
    expect(parseStudioCliArguments(['--print-token']).printToken).toBe(true)
  })

  it('update --tag 指定 Release 目标和完整实例参数', () => {
    expect(
      parseStudioCliArguments([
        'update',
        '--tag',
        'v0.4.0',
        '--repo',
        'example/manager',
        '--root',
        '/tmp/isolated',
        '--port',
        '4190',
      ]),
    ).toMatchObject({
      command: 'update',
      source: 'release',
      tag: 'v0.4.0',
      repo: 'example/manager',
      root: '/tmp/isolated',
      port: '4190',
    })
  })

  it('npm 更新支持 latest、固定版本与显式 registry', () => {
    expect(parseStudioCliArguments(['update', '--source', 'npm'])).toMatchObject({
      command: 'update',
      source: 'npm',
    })
    expect(
      parseStudioCliArguments([
        'update',
        '--source',
        'npm',
        '--version',
        '0.4.0',
        '--registry',
        'https://registry.example.test',
        '--root',
        '/tmp/isolated',
      ]),
    ).toMatchObject({
      command: 'update',
      source: 'npm',
      version: '0.4.0',
      registry: 'https://registry.example.test',
      root: '/tmp/isolated',
    })
    expect(parseStudioCliArguments(['update', 'latest', '--source', 'npm']).version).toBe('latest')
    expect(parseStudioCliArguments(['update', 'v0.4.0']).version).toBe('v0.4.0')
  })

  it('Release 更新支持标签别名与版本参数', () => {
    expect(parseStudioCliArguments(['update', '--tag', 'v0.4.0', '--repo', 'example/manager']).tag).toBe(
      'v0.4.0',
    )
    expect(parseStudioCliArguments(['update', '--tag', 'superagent-studio@v0.4.0', '--repo', 'example/manager']).tag).toBe(
      'superagent-studio@v0.4.0',
    )
    expect(parseStudioCliArguments(['update', '--version', '0.4.0']).version).toBe('0.4.0')
  })

  it.each([['--help'], ['-h'], ['help'], ['start', '--help'], ['update', '--source', 'npm', '--help']])(
    '帮助%s以纯解析结果返回',
    (...argv) => {
      expect(parseStudioCliArguments(argv).command).toBe('help')
    },
  )

  it.each([['--version'], ['-v'], ['version']])('版本%s以纯解析结果返回', (...argv) => {
    expect(parseStudioCliArguments(argv).command).toBe('version')
  })

  it.each([['updat'], ['start', '--unknown'], ['--source=npm']])('拒绝未知命令或参数%s', (...argv) => {
    expect(() => parseStudioCliArguments(argv)).toThrow(/未知命令|未知参数/)
  })

  it.each([
    ['--port'],
    ['--root', '--open'],
    ['update', '--source'],
    ['update', '--version'],
    ['update', '--tag'],
    ['--host', '   '],
  ])('拒绝缺值参数%s', (...argv) => {
    expect(() => parseStudioCliArguments(argv)).toThrow('参数缺少值')
  })

  it.each([
    ['-p', '3090', '--port', '4190'],
    ['--open', '--open'],
    ['update', '--source', 'npm', '--source', 'npm'],
    ['--help', '-h'],
  ])('拒绝重复参数和重复别名%s', (...argv) => {
    expect(() => parseStudioCliArguments(argv)).toThrow('参数重复')
  })

  it.each([
    ['update', '0.4.0', '--version', '0.5.0'],
    ['update', '--tag', 'v0.4.0', '--version', '0.4.0'],
    ['update', '0.4.0', '0.5.0'],
  ])('拒绝重复目标%s', (...argv) => {
    expect(() => parseStudioCliArguments(argv)).toThrow('参数重复')
  })

  it.each([
    ['start', 'extra'],
    ['help', 'start'],
    ['version', 'extra'],
    ['update', 'start'],
  ])('拒绝多余位置参数%s', (...argv) => {
    expect(() => parseStudioCliArguments(argv)).toThrow('多余的位置参数')
  })

  it('拒绝已移除的 --update 参数', () => {
    expect(() => parseStudioCliArguments(['--update', 'v0.4.0'])).toThrow('未知参数：--update')
  })

  it.each([
    ['start', '--repo', 'example/manager'],
    ['--source', 'npm'],
    ['update', '--open'],
    ['update', '--print-token'],
    ['version', '--root', '/tmp/isolated'],
  ])('拒绝命令专属参数交叉使用%s', (...argv) => {
    expect(() => parseStudioCliArguments(argv)).toThrow(/只能用于 update|不能与/)
  })

  it.each([
    ['update', '--source', 'git'],
    ['update', '--source', 'npm', '--tag', 'v0.4.0'],
    ['update', '--source', 'npm', '--repo', 'example/manager'],
    ['update', '--registry', 'https://registry.example.test'],
  ])('拒绝渠道参数错位%s', (...argv) => {
    expect(() => parseStudioCliArguments(argv)).toThrow()
  })

  it.each(['0.4.0-rc.1', '^0.4.0', '01.4.0', '0.4.0;echo', '../0.4.0'])('拒绝非稳定目标%s', (target) => {
    expect(() => parseStudioCliArguments(['update', '--version', target])).toThrow('版本格式不合法')
  })
})
