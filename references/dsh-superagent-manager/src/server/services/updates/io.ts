export interface UpdateCommandResult {
  ok: boolean
  code?: number | string
  stdout: string
  stderr: string
}

export interface UpdateRecoveryIo {
  exists(path: string): boolean
  run(command: string, args: string[], timeout?: number): Promise<UpdateCommandResult>
}

export interface UpdateDeploymentIo extends UpdateRecoveryIo {
  pnpm(cwd: string, args: string[], timeout: number, useProxy: boolean): Promise<UpdateCommandResult>
  writeText(path: string, text: string): void
}

export const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error))

export async function checked(
  io: UpdateRecoveryIo,
  command: string,
  args: string[],
  action: string,
  timeout = 10_000,
) {
  const result = await io.run(command, args, timeout)
  if (!result.ok)
    throw new Error(`${action}：${result.stderr || result.stdout || `退出码 ${result.code}`}`)
  return result
}

export async function isLink(io: UpdateRecoveryIo, path: string): Promise<boolean> {
  const result = await io.run('test', ['-L', path], 10_000)
  if (!result.ok && result.code !== 1) throw new Error(`无法检查更新路径：${path}`)
  return result.ok
}
