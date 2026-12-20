export const unpackBinary = String.raw`
import gzip, hashlib, json, os, stat, sys, tarfile, zipfile
from pathlib import Path, PurePosixPath

root = Path(sys.argv[1]).resolve(strict=True)
entry = sys.argv[2]
artifacts = json.loads(sys.argv[3])
parts = [root / ('.package-%d' % n) for n in range(len(artifacts))]
if Path(sys.argv[1]).is_symlink() or set(root.iterdir()) != set(parts):
    sys.exit(22)
for part, spec in zip(parts, artifacts):
    if part.is_symlink() or not part.is_file():
        sys.exit(22)
    size = part.stat().st_size
    if size <= 0 or size > 1024**3 or size != spec.get('size', size):
        sys.exit(21)
    if spec.get('sha256'):
        digest = hashlib.sha256()
        with part.open('rb') as stream:
            for block in iter(lambda: stream.read(1024**2), b''):
                digest.update(block)
        if digest.hexdigest() != spec['sha256']:
            sys.exit(21)

links = []
written = 0
count = 0

def safe_path(name):
    global count
    count += 1
    path = PurePosixPath(name)
    if count > 100000 or path.is_absolute() or '..' in path.parts or '\\' in name or ':' in name:
        sys.exit(22)
    dest = root.joinpath(*path.parts)
    if dest in parts or dest == root / '.manager-cli.json':
        sys.exit(22)
    return dest

def write_file(dest, stream, mode):
    global written
    dest.parent.mkdir(parents=True, exist_ok=True)
    with stream, dest.open('xb') as output:
        for block in iter(lambda: stream.read(1024**2), b''):
            written += len(block)
            if written > 2 * 1024**3:
                sys.exit(22)
            output.write(block)
    dest.chmod(0o755 if mode & 0o111 else 0o644)

def defer_link(dest, value):
    if not value or os.path.isabs(value) or '\\' in value or ':' in value:
        sys.exit(22)
    target = Path(os.path.normpath(dest.parent / value))
    if root not in target.parents or target in parts:
        sys.exit(22)
    links.append((dest, target))

def extract_tar(part):
    with tarfile.open(part, 'r:*') as archive:
        for member in archive:
            dest = safe_path(member.name)
            if member.isdir():
                dest.mkdir(parents=True, exist_ok=True)
            elif member.isfile():
                write_file(dest, archive.extractfile(member), member.mode)
            elif member.issym():
                defer_link(dest, member.linkname)
            else:
                sys.exit(22)

def extract_zip(part):
    with zipfile.ZipFile(part) as archive:
        for member in archive.infolist():
            dest = safe_path(member.filename)
            mode = member.external_attr >> 16
            if member.is_dir():
                dest.mkdir(parents=True, exist_ok=True)
            elif stat.S_ISLNK(mode) and member.file_size <= 4096:
                defer_link(dest, archive.read(member).decode('utf-8'))
            elif stat.S_IFMT(mode) in (0, stat.S_IFREG):
                write_file(dest, archive.open(member), mode)
            else:
                sys.exit(22)

for part, spec in zip(parts, artifacts):
    if 'gzipEntry' in spec:
        dest = safe_path(spec['gzipEntry'])
        write_file(dest, gzip.open(part, 'rb'), 0o755)
        if not dest.stat().st_size:
            sys.exit(23)
    elif spec['url'].endswith('.zip'):
        extract_zip(part)
    else:
        extract_tar(part)
    part.unlink()

layout = json.loads(sys.argv[4])
if layout:
    os.link(safe_path(layout['linkFrom']), safe_path(entry))
    with safe_path(layout['metadata']['filename']).open('x') as config:
        json.dump(layout['metadata']['values'], config)

for dest, target in links:
    dest.parent.mkdir(parents=True, exist_ok=True)
for dest, target in links:
    dest.symlink_to(os.path.relpath(target, dest.parent))
for dest, target in links:
    if root not in dest.resolve().parents:
        sys.exit(22)
binary = root / entry
if not binary.is_file() or root not in binary.resolve().parents or not binary.stat().st_size:
    sys.exit(23)
binary.chmod(0o755)
if os.name == 'posix' and not os.access(binary, os.X_OK):
    sys.exit(23)
`
