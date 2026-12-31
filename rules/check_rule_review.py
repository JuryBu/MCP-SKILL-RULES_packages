from hashlib import sha256
import json
from pathlib import Path
import stat
import sys


def check(condition, reason):
    if not condition:
        raise ValueError(reason)


def read_file(path):
    check(path.is_absolute() and path.resolve(strict=True) == path, "linked or missing path")
    for part in (path, *path.parents):
        info = part.lstat()
        check(not stat.S_ISLNK(info.st_mode) and not getattr(info, "st_file_attributes", 0) & 1024, "link")
    check(path.is_file() and path.stat().st_nlink == 1, "expected a private regular file")
    data = path.read_bytes()
    check(data.strip(), "empty evidence")
    return data


def read_group(base, group, seen):
    check(isinstance(group, dict) and group, "missing files")
    for relative, expected in group.items():
        name = Path(relative)
        check(relative and not name.anchor and ".." not in name.parts and ":" not in relative, "unsafe path")
        path = base / name
        check(path not in seen, "reused file")
        seen.add(path)
        check(sha256(read_file(path)).hexdigest() == expected, "content changed")


def audit(args):
    book = read_file(Path(__file__).absolute().with_name("RULES_MAINTENANCE_PLAYBOOK.md"))
    digest = sha256(book).hexdigest()
    if not args:
        print(book.decode("utf-8"))
        print("guide:", digest)
        return
    check(len(args) == 1, "expected one review record")
    record = Path(args[0]).absolute()
    data = json.loads(read_file(record).decode("utf-8-sig"))
    check(isinstance(data, dict) and data.get("guide") == digest, "read the current guide")
    check(data.get("host") in ("antigravity", "codex"), "missing host")
    seen = {record}
    read_group(record.parent, data.get("draft"), seen)
    evidence = data.get("evidence")
    check(isinstance(evidence, dict), "missing evidence")
    for kind in ("case", "control", "reader", "lesson"):
        read_group(record.parent, evidence.get(kind), seen)
    check(data.get("decision") == "verified", "review still open")
    print("Review files match:", data["host"], digest)


if __name__ == "__main__":
    try:
        audit(sys.argv[1:])
    except (OSError, ValueError, TypeError) as error:
        print("Review incomplete:", str(error) if type(error) is ValueError else type(error).__name__, file=sys.stderr)
        raise SystemExit(1)
