import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  IS_WIN_HOST, WSL_INFO, rtExec, rtExecWithInput, rtExists, rtReadText, rtRemoveTree, rtWriteText,
} from '../../src/server/infra/runtime.js'

function template(name: string) {
  return readFileSync(fileURLToPath(new URL(`../../templates/bin/${name}`, import.meta.url)), 'utf8')
}

describe('技能与 MCP 的实际启动脚本装配', () => {
  it('新建脚本采用当前布局，并将明确 profile 传给 prepare 配置', () => {
    const script = template('new-project')
    expect(script).toContain('$BASE/data/projects/$PROFILE/machine.patch.yml')
    expect(script).toContain('$BASE/toolchain/dsh/bin/dsh')
    expect(script).toContain('link:$BASE/bundles/dsh-superagent')
    expect(script).toContain('skills.env')
    expect(script).toContain("CURRENT_STAGE='6. base clone'")
    expect(script).toContain('[CREATE_FAILURE] exit=%s line=%s stage=%s command=%s')
    expect(script).toContain('GIT_TERMINAL_PROMPT=0')
    expect(script).toContain('git -C "$CLONE" ls-remote --exit-code --heads origin')
    expect(script).toContain('baseline branch $BRANCH does not exist or cannot be read')
    expect(script).toContain("trap 'status=\\$?; failed_line=\\$LINENO; failed_command=\\$BASH_COMMAND")
    expect(script).toContain('cat > "$BASE/bin/superagent-cli-$PROFILE" <<WRAP')
    expect(script).toContain('"$PORT" "$REPO" "$CLONE" "$ALLOW" "$BRANCH" "$REPOSITORY_PROVIDER" "$REPOSITORY_BASE_URL" "$PROFILE" "$INITIAL_EXECUTOR"')
    expect(script).toMatch(/- id: dsh-superagent\r?\n  config:\r?\n    profileId: "\$PROFILE"/)
    const configure = template('configure-project.py')
    expect(configure).toContain('prepare-profile-workspace')
    expect(configure).toContain('shlex.quote(profile)')
    expect(configure).toContain('"baseBranch": base_branch')
  })

  it.runIf(!IS_WIN_HOST || WSL_INFO.available)('按初始化选项生成本机路由，内置 DSH 沿用插件默认值', async () => {
    const code = `__name__ = "configure_project"
${template('configure-project.py')}
print(json.dumps([initial_executor_settings("dsh", "prepare"),
  initial_executor_settings("fixture-agent", "prepare", ".fixture/skills", "workspace-json")]))`
    const result = await rtExecWithInput('python3', ['-B', '-'], code, { timeout: 10_000 })
    expect(result.ok, result.stderr).toBe(true)
    const [builtin, local] = JSON.parse(result.stdout)
    expect(builtin).toEqual({ prepare: 'prepare' })
    const { prepare, routing, ...extra } = local
    expect(extra).toEqual({})
    expect(prepare).toBe('prepare --skill-dir .fixture/skills --mcp-layout workspace-json')
    expect(routing.rules).toEqual([])
    expect(routing.targets.find((target: { id: string }) => target.id === routing.defaultTargetId))
      .toMatchObject({ kind: 'hosted-agent', nodeId: 'self', providerId: 'fixture-agent' })
  })

  it.runIf(!IS_WIN_HOST || WSL_INFO.available)('真正的 dsh shim 只读所选 Profile 的 skills.env，使用假 DSH 验证', async () => {
    const base = IS_WIN_HOST ? '/tmp' : tmpdir()
    const directory = posix.join(base, `superagent-studio-shim-test-${randomUUID()}`)
    const checked = async (command: string, args: string[]) => {
      const result = await rtExec(command, args, { timeout: 10_000 })
      if (!result.ok) throw new Error(`${command}：${result.stderr}`)
      return result.stdout
    }
    try {
      rtWriteText(posix.join(directory, 'config/env.local'), 'export SAM_TEST_COMMON=common\n')
      rtWriteText(posix.join(directory, 'config/models.patch.yml'), '')
      // init.sh 会创建 state/；shim 的 bundle 锁文件位于该目录。
      rtWriteText(posix.join(directory, 'state/.keep'), '')
      for (const profile of ['alpha', 'beta']) {
        rtWriteText(posix.join(directory, `data/projects/${profile}/skills.env`), `export SAM_TEST_SECRET=${profile}-secret\n`)
        rtWriteText(posix.join(directory, `data/projects/${profile}/machine.patch.yml`), '# 隔离配置\n')
      }
      const fakeDsh = posix.join(directory, 'toolchain/dsh/bin/dsh')
      rtWriteText(fakeDsh, '#!/usr/bin/env bash\nprintf "%s\\n" "$SAM_TEST_COMMON|$SAM_TEST_SECRET|$DSH_HOME"\nprintf "%s\\n" "$@"\n', 0o700)
      const executable = await rtExec('test', ['-x', fakeDsh], { timeout: 10_000 })
      if (!executable.ok) {
        const [identity, stat, mount] = await Promise.all([
          rtExec('id', [], { timeout: 10_000 }),
          rtExec('stat', ['-c', '%U:%G %a %n', '--', directory, posix.dirname(fakeDsh), fakeDsh], { timeout: 10_000 }),
          rtExec('findmnt', ['-T', fakeDsh, '-o', 'TARGET,OPTIONS'], { timeout: 10_000 }),
        ])
        throw new Error(`rtWriteText(0700) 未生成可执行文件；WSL=${JSON.stringify(WSL_INFO)}；${identity.stdout}；${stat.stdout}；${mount.stdout}`)
      }
      const shim = posix.join(directory, 'bin/dsh')
      rtWriteText(shim, template('dsh').replaceAll('@ROOT@', directory).replaceAll('@DSH_HOME@', `${directory}/dsh-home`), 0o700)
      const alpha = await checked('bash', [shim, '--profile=alpha', '--no-open'])
      expect(alpha).toContain(`common|alpha-secret|${directory}/dsh-home`)
      expect(alpha).toContain(`${directory}/data/projects/alpha/machine.patch.yml`)
      expect(alpha).not.toContain('beta-secret')
      const beta = await checked('bash', [shim, '--profile', 'beta'])
      expect(beta).toContain('common|beta-secret|')
      expect(beta).toContain(`${directory}/config/models.patch.yml`)
      const prepare = posix.join(directory, 'bin/prepare-profile-workspace')
      rtWriteText(prepare, template('prepare-profile-workspace').replaceAll('@ROOT@', directory), 0o700)
      rtWriteText(posix.join(directory, 'skills/skill-one/SKILL.md'), '# 隔离技能\n')
      rtWriteText(posix.join(directory, 'data/projects/alpha/mcp.json'), '{"mcpServers":{}}\n')
      await checked('mkdir', ['-p', '--', `${directory}/data/projects/alpha/skills`, `${directory}/worktree`])
      await checked('ln', ['-s', `${directory}/skills/skill-one`, `${directory}/data/projects/alpha/skills/skill-one`])
      await checked('bash', [prepare, '--profile', 'alpha', '--dir', `${directory}/worktree`, '--executor', 'claude-code'])
      expect(await checked('cat', [`${directory}/worktree/.claude/skills/skill-one/SKILL.md`])).toContain('隔离技能')
      expect((await checked('cat', [`${directory}/worktree/.mcp.json`])).trim()).toBe('{"mcpServers":{}}')
      expect(rtReadText(`${directory}/data/projects/alpha/skills.env`)).toContain('alpha-secret')
    } finally {
      if (posix.dirname(directory) !== base || !/^superagent-studio-shim-test-[a-f\d-]{36}$/.test(posix.basename(directory)))
        throw new Error('测试清理目录越界')
      if (rtExists(directory)) {
        const actual = (await checked('realpath', ['--', directory])).trim()
        const realBase = (await checked('realpath', ['--', base])).trim()
        if (posix.dirname(actual) !== realBase) throw new Error('测试清理实际路径越界')
        await rtRemoveTree(directory)
      }
    }
  }, 30_000)
})
