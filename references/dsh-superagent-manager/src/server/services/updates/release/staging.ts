import { posix } from 'node:path'
import { checked, type UpdateDeploymentIo } from '../io.js'
import type { PrebuiltBundle } from './package.js'

// 只在本轮新建的源码副本写 lib；文本资源仅允许 CRLF/LF 差异，继续由 Git 管理及恢复。
const MATERIALIZE_RELEASE = String.raw`
const fs = require('node:fs'), path = require('node:path');
const [input, supplied] = process.argv.slice(1), source = fs.realpathSync(supplied);
const files = JSON.parse(fs.readFileSync(input, 'utf8'));
const archive = new Map(files.map(file => [file.path, Buffer.from(file.data, 'base64')]));
const manifest = JSON.parse(archive.get('package.json').toString());
const original = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
const canonical = value => JSON.stringify(value && typeof value === 'object'
  ? (Array.isArray(value) ? value.map(v => JSON.parse(canonical(v))) : Object.fromEntries(Object.keys(value).sort().map(k => [k, JSON.parse(canonical(value[k]))])))
  : value === undefined ? null : value);
for (const key of ['name', 'version', 'type', 'main', 'exports', 'dsh', 'engines', 'dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta', 'devDependencies']) {
  if (canonical(manifest[key]) !== canonical(original[key])) throw new Error('Release 包与 tag 的清单不一致: ' + key);
}
function regular(name) {
  const file = path.join(source, name);
  if (!fs.lstatSync(file).isFile() || fs.realpathSync(file) !== file) throw new Error('tag 运行资源不是普通文件: ' + name);
  return fs.readFileSync(file);
}
function resource(name) {
  return /^(prompts\/|skills\/|locale\/.*\.json$|cordis\.patch\.yml$)/.test(name);
}
function compare(name) {
  const data = archive.get(name);
  if (!data) throw new Error('Release 包与 tag 的运行资源不一致或缺失: ' + name);
  const original = regular(name);
  if (data.equals(original)) return;
  const text = value => {
    const string = value.toString('utf8');
    return Buffer.from(string, 'utf8').equals(value) ? string.replace(/\r\n/g, '\n') : null;
  };
  if ((/\.(?:md|json|ya?ml)$/.test(name) || name === 'scripts/dsh-superagent') &&
      text(data) !== null && text(data) === text(original)) return;
  throw new Error('Release 包与 tag 的运行资源不一致或缺失: ' + name);
}
function visit(name) {
  const full = path.join(source, name), stat = fs.lstatSync(full);
  if (stat.isDirectory()) for (const entry of fs.readdirSync(full)) visit(name + '/' + entry);
  else if (resource(name)) compare(name);
}
for (const name of ['prompts', 'skills', 'locale', 'cordis.patch.yml']) {
  if (fs.existsSync(path.join(source, name))) visit(name);
}
for (const name of archive.keys()) if (resource(name)) compare(name);
// v0.2.0 的包未包含控制脚本，沿用同一 tag 的脚本；新版包包含时也必须一致。
regular('scripts/dsh-superagent');
if (archive.has('scripts/dsh-superagent')) compare('scripts/dsh-superagent');
const lib = path.join(source, 'lib');
if (fs.existsSync(lib)) throw new Error('隔离源码副本不应携带旧 lib 目录');
fs.mkdirSync(lib, { mode: 0o700 });
for (const file of files) {
  if (!file.path.startsWith('lib/')) continue;
  const destination = path.resolve(source, file.path);
  if (!destination.startsWith(lib + path.sep)) throw new Error('Release 产物路径越界');
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  fs.writeFileSync(destination, Buffer.from(file.data, 'base64'), { flag: 'wx', mode: 0o600 | (file.mode & 0o111) });
}
`

const VERIFY_DEPENDENCIES = `
const fs = require('node:fs'), path = require('node:path');
const source = process.argv[1], pkg = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
const names = new Set([...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.peerDependencies || {})]);
for (const name of names) {
  if (pkg.peerDependenciesMeta?.[name]?.optional && !pkg.dependencies?.[name]) continue;
  require.resolve(name, { paths: [source] });
}
`

export async function stagePrebuiltBundle(
  release: PrebuiltBundle,
  source: string,
  io: UpdateDeploymentIo,
): Promise<void> {
  const input = posix.join(posix.dirname(source), 'release-files.json')
  io.writeText(input, JSON.stringify(release.files.map(file => ({
    path: file.path, data: file.data.toString('base64'), mode: file.mode,
  }))))
  await checked(io, 'node', ['-e', MATERIALIZE_RELEASE, input, source], '校验并准备 Release 预构建产物失败', 0)
  await checked(io, 'node', ['--check', posix.join(source, 'lib', 'index.js')], 'Release 插件入口语法检查失败', 15_000)
}

export async function verifyReleaseDependencies(io: UpdateDeploymentIo, source: string): Promise<void> {
  await checked(io, 'node', ['-e', VERIFY_DEPENDENCIES, source], 'Release 运行依赖不完整', 15_000)
}
