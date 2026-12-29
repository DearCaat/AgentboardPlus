import { shellQuote } from './shellQuote'
import type { Session } from '../shared/types'

const harnessProbe = String.raw`
import datetime
import json
import os
import re
import shlex
import signal
import sqlite3
import stat
import subprocess
import sys
from collections import defaultdict
from pathlib import Path

# The terminal catalog still works if optional identity collection times out.
signal.alarm(2)
uuid = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", re.I)
uuid_lock = re.compile(r"^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.lock$", re.I)
pane_key = re.compile(r"[0-9]+:@[0-9]+:[0-9]+")
linux = sys.platform.startswith("linux")
machine_id = ""
if linux:
    for candidate in ("/etc/machine-id", "/var/lib/dbus/machine-id"):
        try:
            machine_id = Path(candidate).read_text().strip()
        except OSError:
            continue
        if machine_id:
            break

def processes():
    rows = subprocess.check_output(
        ["ps", "-axo", "pid=,ppid=,lstart=,comm="],
        env={**os.environ, "LC_ALL": "C", "TZ": "UTC"},
        text=True, errors="replace", timeout=1,
    )
    snapshot = {}
    children = defaultdict(list)
    for row in rows.splitlines():
        fields = row.split(None, 7)
        if len(fields) != 8:
            continue
        pid, parent = map(int, fields[:2])
        snapshot[pid] = (parent, " ".join(fields[2:7]), os.path.basename(fields[7]))
        children[parent].append(pid)
    return snapshot, children

_BOOL_FLAGS = {
    "claude": {"--dangerously-skip-permissions", "--allow-dangerously-skip-permissions"},
    "claude-rp": {"--dangerously-skip-permissions", "--allow-dangerously-skip-permissions"},
    "antigravity": {"--dangerously-skip-permissions", "--sandbox", "--remote-control", "--remote-agent"},
    "codex": {"--yolo", "--dangerously-bypass-approvals-and-sandbox", "--full-auto"},
}
_VAL_FLAGS = {
    "claude": {"--permission-mode", "--model", "--effort", "--agent", "--add-dir"},
    "claude-rp": {"--permission-mode", "--model", "--effort", "--agent", "--add-dir"},
    "antigravity": {"--mode", "--model", "--effort", "--agent", "--project", "--add-dir"},
    "codex": {"--model", "-m", "--ask-for-approval", "-a", "--sandbox", "-s", "--profile", "-p"},
}
_CODEX_SAFE_CONFIG_PREFIXES = ("model_reasoning_effort=", "approval_policy=", "sandbox_mode=", "model=")

def read_argv_map(pids):
    argv_map = {}
    if not pids:
        return argv_map
    if linux:
        for pid in pids:
            try:
                raw = (Path("/proc") / str(pid) / "cmdline").read_bytes()
                parts = [os.fsdecode(part) for part in raw.split(b"\0") if part]
                if parts:
                    argv_map[pid] = parts
            except OSError:
                continue
        return argv_map
    try:
        rows = subprocess.check_output(
            ["ps", "-ww", "-o", "pid=,args=", "-p", ",".join(str(p) for p in sorted(pids))],
            env={**os.environ, "LC_ALL": "C"},
            text=True, errors="replace", timeout=1,
        )
        for row in rows.splitlines():
            row = row.strip()
            if not row:
                continue
            fields = row.split(None, 1)
            if len(fields) != 2 or not fields[0].isdigit():
                continue
            try:
                argv_map[int(fields[0])] = shlex.split(fields[1])
            except ValueError:
                argv_map[int(fields[0])] = fields[1].split()
    except (OSError, subprocess.SubprocessError):
        pass
    return argv_map

def extract_launch_flags(agent_type, argv):
    if not argv or len(argv) < 2:
        return []
    bool_flags = _BOOL_FLAGS.get(agent_type, set())
    val_flags = _VAL_FLAGS.get(agent_type, set())
    out = []
    i = 1
    while i < len(argv):
        tok = argv[i]
        if tok == "--":
            break
        if tok in bool_flags:
            if tok not in out:
                out.append(tok)
            i += 1
            continue
        if tok in val_flags:
            if i + 1 < len(argv) and argv[i + 1] and not argv[i + 1].startswith("-"):
                val = argv[i + 1]
                if len(val) <= 256:
                    out.extend([tok, val])
                i += 2
                continue
            i += 1
            continue
        if agent_type == "codex" and tok in ("-c", "--config"):
            if i + 1 < len(argv) and argv[i + 1].startswith(_CODEX_SAFE_CONFIG_PREFIXES) and len(argv[i + 1]) <= 256:
                out.extend(["-c", argv[i + 1]])
                i += 2
                continue
            i += 1
            continue
        if "=" in tok:
            k, v = tok.split("=", 1)
            if k in val_flags and v and len(v) <= 256:
                out.extend([k, v])
            elif agent_type == "codex" and k in ("-c", "--config") and v.startswith(_CODEX_SAFE_CONFIG_PREFIXES) and len(v) <= 256:
                out.extend(["-c", v])
        i += 1
    return out[:24]

def latest_response(config, cwd, session_id):
    if not isinstance(cwd, str) or not cwd.startswith("/"):
        return None
    slug = re.sub(r"[^A-Za-z0-9-]", "-", cwd)
    path = Path(config) / "projects" / slug / (session_id + ".jsonl")
    return response_from_transcript(path, session_id)

def _parse_iso_ms(timestamp):
    if not isinstance(timestamp, str) or not timestamp:
        return None
    try:
        dt = datetime.datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            return None
        return dt.timestamp() * 1000.0
    except ValueError:
        return None

def _ms_to_iso_z(ms):
    dt = datetime.datetime.fromtimestamp(float(ms) / 1000.0, tz=datetime.timezone.utc)
    return dt.isoformat(timespec="milliseconds").replace("+00:00", "Z")

def _has_nonempty_text(content, allowed_types):
    if isinstance(content, str):
        return bool(content.strip())
    if isinstance(content, list):
        for block in content:
            if isinstance(block, str) and block.strip():
                return True
            if (isinstance(block, dict)
                and (not allowed_types or block.get("type") in allowed_types)
                and isinstance(block.get("text"), str)
                and block["text"].strip()):
                return True
    return False

def _extract_response_timestamp(line, session_id):
    try:
        entry = json.loads(line)
        if not isinstance(entry, dict):
            return None
        entry_type = entry.get("type")
        if (entry_type == "PLANNER_RESPONSE" and entry.get("source") == "MODEL"
            and entry.get("synthetic_reason") is None
            and isinstance(entry.get("content"), str) and entry["content"].strip()):
            timestamp = entry.get("created_at")
            return timestamp if _parse_iso_ms(timestamp) is not None else None
        if entry_type == "response_item":
            message = entry.get("payload")
            if not isinstance(message, dict) or message.get("type") != "message" or message.get("role") != "assistant":
                return None
            if not _has_nonempty_text(message.get("content"), ("output_text",)):
                return None
        elif entry_type == "event_msg":
            payload = entry.get("payload")
            if not isinstance(payload, dict):
                return None
            ptype = payload.get("type")
            if ptype == "item_completed":
                item = payload.get("item")
                if not isinstance(item, dict) or item.get("type") != "AgentMessage":
                    return None
                has_text = (
                    (isinstance(item.get("text"), str) and bool(item["text"].strip()))
                    or _has_nonempty_text(item.get("content"), ("Text", "text", "output_text"))
                )
                if not has_text:
                    return None
            elif ptype == "agent_message":
                msg = payload.get("message")
                if not isinstance(msg, str) or not msg.strip():
                    return None
            else:
                return None
        elif (entry_type == "assistant" and entry.get("sessionId") == session_id
              and not entry.get("isSidechain")):
            message = entry.get("message")
            if not isinstance(message, dict) or not _has_nonempty_text(message.get("content"), ("text",)):
                return None
        else:
            return None
        timestamp = entry.get("timestamp")
        return timestamp if _parse_iso_ms(timestamp) is not None else None
    except (TypeError, ValueError, AttributeError, KeyError):
        return None

def response_from_transcript(path, session_id):
    chunk_size = 2 * 1024 * 1024
    max_scan = 16 * 1024 * 1024
    try:
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK), "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode):
                return None
            pos = info.st_size
            scanned = 0
            carry = b""
            while pos > 0 and scanned < max_scan:
                read_len = min(chunk_size, pos, max_scan - scanned)
                pos -= read_len
                scanned += read_len
                stream.seek(pos)
                buf = stream.read(read_len) + carry
                parts = buf.split(b"\n")
                if pos > 0:
                    carry = parts[0]
                    lines = parts[1:]
                else:
                    carry = b""
                    lines = parts
                for line in reversed(lines):
                    if not line:
                        continue
                    ts = _extract_response_timestamp(line, session_id)
                    if ts is not None:
                        return ts
    except OSError:
        pass
    return None

def codex_dirs_and_cwd(pid):
    sqlite_base = os.environ.get("CODEX_SQLITE_HOME") or os.environ.get("CODEX_HOME") or str(Path.home() / ".codex")
    codex_home = os.environ.get("CODEX_HOME") or sqlite_base
    proc_cwd = None
    if linux:
        proc = Path("/proc") / str(pid)
        try:
            proc_cwd = os.readlink(proc / "cwd")
        except OSError:
            proc_cwd = None
        try:
            with (proc / "environ").open("rb") as stream:
                codex_vars = (b"CODEX_SQLITE_HOME=", b"CODEX_HOME=")
                values = dict(item.split(b"=", 1) for item in stream.read(1024 * 1024).split(b"\0")
                              if item.startswith(codex_vars))
            def resolve_dir(raw):
                if not raw:
                    return None
                path_str = os.fsdecode(raw)
                if not Path(path_str).is_absolute():
                    if not proc_cwd:
                        return False
                    path_str = str(Path(proc_cwd) / path_str)
                return path_str
            resolved_sqlite = resolve_dir(values.get(b"CODEX_SQLITE_HOME"))
            resolved_home = resolve_dir(values.get(b"CODEX_HOME"))
            if resolved_sqlite is False or resolved_home is False:
                return None, [], proc_cwd
            if resolved_sqlite or resolved_home:
                sqlite_base = resolved_sqlite or resolved_home
                codex_home = resolved_home or sqlite_base
        except OSError:
            pass
    artifact_dirs = []
    for d in (codex_home, sqlite_base):
        if d and d not in artifact_dirs:
            artifact_dirs.append(d)
    return sqlite_base, artifact_dirs, proc_cwd

def latest_versioned_sqlite(base_dir, stem, default_ver):
    best_ver = -1
    best_path = None
    pattern = re.compile(rf"^{stem}_(\d+)\.sqlite$")
    try:
        with os.scandir(base_dir) as entries:
            for entry in entries:
                match = pattern.match(entry.name)
                if not match:
                    continue
                ver = int(match.group(1))
                if ver > best_ver:
                    best_ver = ver
                    best_path = Path(entry.path)
    except OSError:
        pass
    return best_path or (Path(base_dir) / f"{stem}_{default_ver}.sqlite")

def active_lock_inodes():
    inodes = set()
    if not linux:
        return inodes
    try:
        for line in Path("/proc/locks").read_text(errors="replace").splitlines():
            parts = line.split()
            if len(parts) < 6 or parts[1] == "->":
                continue
            dev_inode = parts[5].split(":")
            if len(dev_inode) == 3 and dev_inode[2].isdigit():
                inodes.add(int(dev_inode[2]))
    except OSError:
        pass
    return inodes

def scan_codex_artifacts(artifact_dirs, norm_prefix, active_inodes):
    prefix_dash = norm_prefix + "-"
    tui_ref_ids = set()
    snapshot_ids = set()
    existing_lock_ids = set()
    active_lock_ids = set()
    for root in artifact_dirs:
        root_path = Path(root)
        for subdir, mode in (
            ("tui-thread-reference-capabilities", "ref"),
            ("shell_snapshots", "snap"),
            ("thread-writer-locks", "lock"),
        ):
            target_dir = root_path / subdir
            try:
                with os.scandir(target_dir) as entries:
                    for entry in entries:
                        name = entry.name
                        if not name.lower().startswith(prefix_dash):
                            continue
                        try:
                            st = entry.stat(follow_symlinks=True)
                        except OSError:
                            continue
                        if not stat.S_ISREG(st.st_mode):
                            continue
                        if mode == "ref":
                            if uuid.fullmatch(name):
                                tui_ref_ids.add(name.lower())
                        elif mode == "snap":
                            if name.endswith(".sh"):
                                head = name.split(".", 1)[0]
                                if uuid.fullmatch(head):
                                    snapshot_ids.add(head.lower())
                        elif mode == "lock":
                            match = uuid_lock.match(name)
                            if match:
                                tid = match.group(1).lower()
                                existing_lock_ids.add(tid)
                                if active_inodes and st.st_ino in active_inodes:
                                    active_lock_ids.add(tid)
            except OSError:
                continue
    return tui_ref_ids, snapshot_ids, existing_lock_ids, active_lock_ids

def query_logs_tui_threads(sqlite_base, norm_prefix):
    found = set()
    database = latest_versioned_sqlite(sqlite_base, "logs", 2)
    if not database.is_file():
        return found
    try:
        con = sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True, timeout=0.05)
        try:
            cols = {row[1] for row in con.execute("PRAGMA table_info(logs)").fetchall()}
            if "thread_id" not in cols or "feedback_log_body" not in cols:
                return found
            rows = con.execute(
                "SELECT DISTINCT thread_id FROM logs "
                "WHERE thread_id >= ? AND thread_id < ? "
                "AND feedback_log_body LIKE ? LIMIT 10",
                (norm_prefix + "-", norm_prefix + ".", "%codex-tui%"),
            ).fetchall()
        finally:
            con.close()
    except (OSError, TypeError, ValueError, sqlite3.Error):
        return found
    for row in rows:
        tid = row[0]
        if isinstance(tid, str) and uuid.fullmatch(tid) and tid.lower().startswith(norm_prefix + "-"):
            found.add(tid.lower())
    return found

def resolve_codex_prefix(pid, prefix):
    if not isinstance(prefix, str) or not re.fullmatch(r"[0-9a-f]{8}", prefix, re.I):
        return None
    norm_prefix = prefix.lower()
    sqlite_base, artifact_dirs, proc_cwd = codex_dirs_and_cwd(pid)
    if not sqlite_base:
        return None
    candidates = []
    excluded_ids = set()
    has_cwd = False
    database = latest_versioned_sqlite(sqlite_base, "state", 5)
    if database.is_file():
        try:
            con = sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True, timeout=0.05)
            try:
                cols = {row[1] for row in con.execute("PRAGMA table_info(threads)").fetchall()}
                if "id" in cols:
                    has_archived = "archived" in cols
                    has_source = "source" in cols
                    has_cwd = "cwd" in cols
                    select_cols = ["id"]
                    if has_archived:
                        select_cols.append("archived")
                    if has_source:
                        select_cols.append("source")
                    if has_cwd:
                        select_cols.append("cwd")
                    rows = con.execute(
                        f"SELECT {', '.join(select_cols)} FROM threads WHERE id LIKE ?",
                        (norm_prefix + "-%",),
                    ).fetchall()
                else:
                    rows = []
            finally:
                con.close()
        except (OSError, TypeError, ValueError, sqlite3.Error):
            rows = []
        for row in rows:
            tid = row[0]
            if not isinstance(tid, str) or not uuid.fullmatch(tid) or not tid.lower().startswith(norm_prefix + "-"):
                continue
            idx = 1
            excluded = False
            if has_archived:
                archived = row[idx]
                idx += 1
                if archived not in (0, None):
                    excluded = True
            if has_source:
                source = row[idx]
                idx += 1
                if source == "exec" or (isinstance(source, str) and source.strip().startswith("{")):
                    excluded = True
            if excluded:
                excluded_ids.add(tid.lower())
                continue
            row_cwd = row[idx] if has_cwd else None
            candidates.append((tid, row_cwd))

    if len(candidates) == 1:
        return candidates[0][0]

    active_inodes = active_lock_inodes() if linux else set()
    tui_ref_ids, snapshot_ids, existing_lock_ids, active_lock_ids = scan_codex_artifacts(
        artifact_dirs, norm_prefix, active_inodes
    )
    tui_ids = (tui_ref_ids | snapshot_ids) - excluded_ids

    if len(candidates) > 1:
        active_matches = [cand for cand in candidates if cand[0].lower() in active_lock_ids]
        existing_matches = [cand for cand in candidates if cand[0].lower() in existing_lock_ids]
        if active_matches:
            candidates = active_matches
        elif existing_matches:
            candidates = existing_matches
        if len(candidates) == 1:
            return candidates[0][0]

        tui_matches = [cand for cand in candidates if cand[0].lower() in tui_ids]
        if tui_matches:
            candidates = tui_matches
        if len(candidates) == 1:
            return candidates[0][0]

        if has_cwd and proc_cwd:
            cwd_matches = [cand for cand in candidates if cand[1] == proc_cwd]
            if len(cwd_matches) == 1:
                return cwd_matches[0][0]
        return None

    # Pre-materialized fallback: Codex 0.178+/0.179+ defers writing state_5.sqlite
    # and rollout JSONL until the first turn or idle shutdown.
    effective_locks = (active_lock_ids if active_lock_ids else existing_lock_ids) - excluded_ids
    if tui_ids:
        if effective_locks:
            matched = tui_ids & effective_locks
            if len(matched) == 1:
                return next(iter(matched))
            if len(matched) > 1:
                return None
        else:
            if len(tui_ids) == 1:
                return next(iter(tui_ids))
            return None

    logs_tui_ids = query_logs_tui_threads(sqlite_base, norm_prefix) - excluded_ids
    if logs_tui_ids:
        if effective_locks:
            matched = logs_tui_ids & effective_locks
            if len(matched) == 1:
                return next(iter(matched))
            if len(matched) > 1:
                return None
        else:
            if len(logs_tui_ids) == 1:
                return next(iter(logs_tui_ids))
            return None

    strict_locks = (
        (active_lock_ids - excluded_ids)
        if (linux and active_inodes)
        else (existing_lock_ids - excluded_ids)
    )
    if len(strict_locks) == 1:
        return next(iter(strict_locks))
    return None

def codex_response_from_history_db(sqlite_base, session_id):
    try:
        database = latest_versioned_sqlite(sqlite_base, "thread_history", 1)
        if not database.exists():
            return None
        con = sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True, timeout=0.05)
        try:
            rows = con.execute(
                "SELECT completed_at_ms, created_at_ms, item_json FROM thread_items "
                "WHERE thread_id = ? AND item_type = 'agentMessage' "
                "ORDER BY rollout_ordinal DESC LIMIT 20",
                (session_id,),
            ).fetchall()
        finally:
            con.close()
        for completed_ms, created_ms, raw in rows:
            try:
                item = json.loads(raw)
            except (TypeError, ValueError):
                continue
            if not isinstance(item, dict):
                continue
            has_text = (
                (isinstance(item.get("text"), str) and bool(item["text"].strip()))
                or _has_nonempty_text(item.get("content"), ("Text", "text", "output_text"))
            )
            if not has_text:
                continue
            ms = completed_ms if isinstance(completed_ms, (int, float)) and completed_ms > 0 else created_ms
            if isinstance(ms, (int, float)) and ms > 0:
                return _ms_to_iso_z(ms)
    except (OSError, TypeError, ValueError, sqlite3.Error):
        pass
    return None

def codex_response(pid, session_id):
    sqlite_base, _, _ = codex_dirs_and_cwd(pid)
    if not sqlite_base:
        return None
    rollout_ts = None
    try:
        database = latest_versioned_sqlite(sqlite_base, "state", 5)
        con = sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True, timeout=0.05)
        try:
            row = con.execute("SELECT rollout_path FROM threads WHERE id = ?", (session_id,)).fetchone()
        finally:
            con.close()
        if row:
            path = Path(row[0])
            if path.is_absolute() and path.name.endswith("-" + session_id + ".jsonl"):
                rollout_ts = response_from_transcript(path, session_id)
    except (OSError, TypeError, ValueError, sqlite3.Error):
        pass
    history_ts = codex_response_from_history_db(sqlite_base, session_id)
    if rollout_ts and history_ts:
        r_ms = _parse_iso_ms(rollout_ts)
        h_ms = _parse_iso_ms(history_ts)
        if h_ms is not None and (r_ms is None or h_ms > r_ms):
            return history_ts
        return rollout_ts
    return rollout_ts or history_ts

def antigravity_home(pid):
    home = (os.environ.get("AGENTBOARD_ANTIGRAVITY_HOME")
            or os.environ.get("ANTIGRAVITY_APP_DATA_DIR")
            or str(Path.home() / ".gemini" / "antigravity-cli"))
    if linux:
        try:
            proc = Path("/proc") / str(pid)
            with (proc / "environ").open("rb") as stream:
                agy_vars = (b"AGENTBOARD_ANTIGRAVITY_HOME=", b"ANTIGRAVITY_APP_DATA_DIR=")
                values = dict(item.split(b"=", 1) for item in stream.read(1024 * 1024).split(b"\0")
                              if item.startswith(agy_vars))
            configured = values.get(b"AGENTBOARD_ANTIGRAVITY_HOME") or values.get(b"ANTIGRAVITY_APP_DATA_DIR")
            if configured:
                home = os.fsdecode(configured)
                if not Path(home).is_absolute():
                    home = str(Path(os.readlink(proc / "cwd")) / home)
        except OSError:
            pass
    return home

def agy_root(pane_pid, snapshot):
    rows, children = snapshot
    pending = [pane_pid]
    roots = []
    while pending:
        pid = pending.pop()
        row = rows.get(pid)
        if not row:
            continue
        if row[2] == "agy":
            roots.append(pid)
        else:
            pending.extend(children.get(pid, ()))
    return roots[0] if len(roots) == 1 else None

def agy_locks(pid_homes):
    found = defaultdict(set)
    if not pid_homes:
        return found
    presence_dirs = {pid: os.path.realpath(os.path.join(home, "presence"))
                     for pid, home in pid_homes.items()}
    if linux:
        for pid, presence_dir in presence_dirs.items():
            fd_dir = Path("/proc") / str(pid) / "fd"
            fdinfo_dir = Path("/proc") / str(pid) / "fdinfo"
            try:
                entries = list(fd_dir.iterdir())
            except OSError:
                continue
            for entry in entries:
                try:
                    target = os.readlink(entry)
                    match = uuid_lock.match(os.path.basename(target))
                    if not match or os.path.realpath(os.path.dirname(target)) != presence_dir:
                        continue
                    flags = 0
                    for line in (fdinfo_dir / entry.name).read_text().splitlines():
                        if line.startswith("flags:"):
                            flags = int(line.split()[1], 8)
                            break
                    if (flags & 3) not in (1, 2):
                        continue
                    if stat.S_ISREG(os.stat(target).st_mode):
                        found[pid].add(match.group(1))
                except (OSError, ValueError):
                    continue
        return found
    try:
        proc = subprocess.run(
            ["lsof", "-nP", "-p", ",".join(str(p) for p in sorted(pid_homes)), "-F0pftan"],
            capture_output=True, text=True, errors="replace", timeout=1,
        )
    except (OSError, subprocess.SubprocessError):
        return found
    cur_pid = 0
    cur = {}
    def flush():
        if cur_pid in presence_dirs and cur.get("t") == "REG" and cur.get("a") in ("w", "u"):
            target = cur.get("n", "")
            match = uuid_lock.match(os.path.basename(target))
            if match and os.path.realpath(os.path.dirname(target)) == presence_dirs[cur_pid]:
                found[cur_pid].add(match.group(1))
    for raw in proc.stdout.split("\0"):
        field = raw.lstrip("\n")
        if not field:
            continue
        key, value = field[0], field[1:]
        if key == "p":
            flush()
            cur = {}
            try:
                cur_pid = int(value)
            except ValueError:
                cur_pid = 0
        elif key == "f":
            flush()
            cur = {}
        elif key in ("a", "t", "n"):
            cur[key] = value
    flush()
    return found

def agy_response(home, session_id):
    path = Path(home) / "brain" / session_id / ".system_generated" / "logs" / "transcript.jsonl"
    return response_from_transcript(path, session_id)

def process_registry(pid, started):
    config = os.environ.get("CLAUDE_CONFIG_DIR") or str(Path.home() / ".claude")
    proc = Path("/proc") / str(pid)
    try:
        if linux:
            # Use the process's own configuration, including custom homes.
            with (proc / "environ").open("rb") as stream:
                env = stream.read(1024 * 1024).split(b"\0")
            for item in env:
                if item.startswith(b"CLAUDE_CONFIG_DIR=") and item[18:]:
                    config = os.fsdecode(item[18:])
                    break
            if not Path(config).is_absolute():
                config = Path(os.readlink(proc / "cwd")) / config
        registry = Path(config) / "sessions" / (str(pid) + ".json")
        with os.fdopen(os.open(registry, os.O_RDONLY | os.O_NONBLOCK), "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                return None
            record = json.loads(stream.read(65536))
        if linux:
            # Linux records starttime in clock ticks within the PID namespace.
            started = (proc / "stat").read_text().rsplit(")", 1)[1].split()[19]
            domain = "linux:" + machine_id + ":" + os.readlink(proc / "ns/pid")
        else:
            domain = "darwin"
        if (record.get("pid") != pid or record.get("kind") != "interactive"
            or record.get("entrypoint") != "cli" or record.get("pidDomain") != domain
            or not isinstance(record.get("version"), str) or not record["version"].startswith("2.")
            or " ".join(str(record.get("procStart", "")).split()) != started):
            return None
        session_id = record.get("sessionId")
        if record.get("parkedJobId") or not isinstance(session_id, str) or not uuid.fullmatch(session_id):
            session_id = None
        return (session_id, config, record.get("cwd"))
    except (OSError, ValueError, IndexError, AttributeError):
        return None

def claude_root(pane_pid, snapshot, records):
    rows, children = snapshot
    pending = [pane_pid]
    registered = []
    named = []
    while pending:
        pid = pending.pop()
        row = rows.get(pid)
        if not row:
            continue
        if pid not in records:
            records[pid] = process_registry(pid, row[1])
        record = records[pid]
        if record is not None:
            # Native records identify versioned binaries and renamed launchers.
            registered.append((pid, *record))
        else:
            if row[2] in ("claude", "claude-rp"):
                named.append((pid, None, None, None))
            pending.extend(children.get(pid, ()))
    roots = registered or named
    return roots[0] if len(roots) == 1 else None

expected_panes = set(json.loads(sys.argv[1]))
panes = {line.strip() for line in sys.stdin if line.strip() in expected_panes and pane_key.fullmatch(line.strip())}
if not panes:
    sys.exit()
def codex_root(pane_pid, snapshot):
    rows, children = snapshot
    pending = [pane_pid]
    roots = []
    while pending:
        pid = pending.pop()
        process = rows.get(pid)
        if not process:
            continue
        if process[2] == "codex":
            roots.append(pid)
        else:
            pending.extend(children.get(pid, ()))
    return roots[0] if len(roots) == 1 else None

before = processes()
records = {}
selected = {}
selected_agy = {}
selected_codex = {}
for pane in panes:
    pane_pid = int(pane.rsplit(":", 1)[1])
    root = claude_root(pane_pid, before, records)
    if root:
        selected[pane] = (pane_pid, *root)
        continue
    agy_pid = agy_root(pane_pid, before)
    if agy_pid:
        selected_agy[pane] = (pane_pid, agy_pid, antigravity_home(agy_pid))
        continue
    codex_pid = codex_root(pane_pid, before)
    if codex_pid:
        selected_codex[pane] = (pane_pid, codex_pid)
codex_panes = json.loads(sys.argv[2])
agy_panes = json.loads(sys.argv[3]) if len(sys.argv) > 3 else {}
codex_prefixes = json.loads(sys.argv[4]) if len(sys.argv) > 4 else {}
if not selected and not codex_panes and not selected_agy and not codex_prefixes and not selected_codex:
    sys.exit()
agy_pid_homes = {pid: home for _, pid, home in selected_agy.values()}
agy_locks_before = agy_locks(agy_pid_homes)
after = processes()
agy_locks_after = agy_locks(agy_pid_homes)
final_records = {}
identities = {}
for pane, (pane_pid, pid, session_id, config, cwd) in selected.items():
    if (before[0][pane_pid] == after[0].get(pane_pid)
        and before[0][pid] == after[0].get(pid)):
        current = claude_root(pane_pid, after, final_records)
        if current and current[0] == pid:
            if (session_id, config, cwd) != current[1:]:
                session_id = None
            response = latest_response(config, cwd, session_id) if session_id else None
            identities[pane] = {"pid": pid, "sessionId": session_id, "lastResponseAt": response}

# If unrelated Claude roots claim the same ID, keep only the harness label.
owners = defaultdict(set)
for item in identities.values():
    if item["sessionId"]:
        owners[item["sessionId"]].add(item["pid"])
for pane, item in identities.items():
    if len(owners[item["sessionId"]]) > 1:
        item["sessionId"] = None
        item["lastResponseAt"] = None
def find_codex_root(pane_pid):
    root = before[0].get(pane_pid)
    if not root or root != after[0].get(pane_pid):
        return None
    pending = [pane_pid]
    roots = []
    while pending:
        pid = pending.pop()
        process = before[0].get(pid)
        if not process:
            continue
        if process[2] == "codex":
            if process == after[0].get(pid):
                roots.append(pid)
        else:
            pending.extend(before[1].get(pid, ()))
    return roots[0] if len(roots) == 1 else None

codex_roots = {}
for pane, session_id in codex_panes.items():
    if pane not in panes or not isinstance(session_id, str) or not uuid.fullmatch(session_id):
        continue
    pane_pid = int(pane.rsplit(":", 1)[1])
    pid = find_codex_root(pane_pid)
    if pid:
        codex_roots[pane] = (pid, session_id)
codex_prefix_roots = {}
for pane, prefix in codex_prefixes.items():
    if pane in codex_panes or pane not in panes or not isinstance(prefix, str) or not re.fullmatch(r"[0-9a-f]{8}", prefix, re.I):
        continue
    pane_pid = int(pane.rsplit(":", 1)[1])
    pid = find_codex_root(pane_pid)
    if pid:
        codex_prefix_roots[pane] = (pid, prefix.lower(), resolve_codex_prefix(pid, prefix))
agy_identities = {}
for pane, (pane_pid, pid, home) in selected_agy.items():
    if (before[0][pane_pid] == after[0].get(pane_pid)
        and before[0][pid] == after[0].get(pid)
        and agy_root(pane_pid, after) == pid):
        first_locks = agy_locks_before.get(pid, set())
        second_locks = agy_locks_after.get(pid, set())
        session_id = None
        from_hint = False
        if len(first_locks) == 1 and first_locks == second_locks:
            session_id = next(iter(first_locks))
        elif not first_locks and not second_locks:
            hint = agy_panes.get(pane)
            if isinstance(hint, str) and uuid.fullmatch(hint):
                session_id = hint
                from_hint = True
        response = agy_response(home, session_id) if session_id else None
        agy_identities[pane] = {"pid": pid, "sessionId": session_id, "lastResponseAt": response, "fromHint": from_hint}
agy_owners = defaultdict(set)
for item in agy_identities.values():
    if item["sessionId"]:
        agy_owners[item["sessionId"]].add(item["pid"])
codex_discovered = {}
for pane, (pane_pid, pid) in selected_codex.items():
    if pane in codex_roots or pane in codex_prefix_roots:
        continue
    if (before[0][pane_pid] == after[0].get(pane_pid)
        and before[0][pid] == after[0].get(pid)
        and codex_root(pane_pid, after) == pid):
        codex_discovered[pane] = pid
all_pids = (
    {item["pid"] for item in identities.values()}
    | {pid for pid, _ in codex_roots.values()}
    | {pid for pid, _, _ in codex_prefix_roots.values()}
    | set(codex_discovered.values())
    | {item["pid"] for item in agy_identities.values()}
)
argv_map = read_argv_map(all_pids)
result = {
    pane: {
        "sessionId": item["sessionId"],
        "lastResponseAt": item["lastResponseAt"],
        "launchFlags": extract_launch_flags("claude", argv_map.get(item["pid"])),
    }
    for pane, item in identities.items()
}
for pane, (pid, session_id) in codex_roots.items():
    result[pane] = {
        "sessionId": session_id,
        "lastResponseAt": codex_response(pid, session_id),
        "launchFlags": extract_launch_flags("codex", argv_map.get(pid)),
    }
for pane, (pid, prefix, resolved) in codex_prefix_roots.items():
    flags = extract_launch_flags("codex", argv_map.get(pid))
    if resolved:
        result[pane] = {
            "sessionId": resolved,
            "resolvedFromPrefix": prefix,
            "lastResponseAt": codex_response(pid, resolved),
            "launchFlags": flags,
        }
    else:
        result[pane] = {
            "sessionId": None,
            "lastResponseAt": None,
            "launchFlags": flags,
        }
for pane, pid in codex_discovered.items():
    result[pane] = {
        "agentType": "codex",
        "sessionId": None,
        "lastResponseAt": None,
        "launchFlags": extract_launch_flags("codex", argv_map.get(pid)),
    }
for pane, item in agy_identities.items():
    if item["sessionId"] and len(agy_owners[item["sessionId"]]) > 1:
        item["sessionId"] = None
        item["lastResponseAt"] = None
    entry = {
        "agentType": "antigravity",
        "sessionId": item["sessionId"],
        "lastResponseAt": item["lastResponseAt"],
        "launchFlags": extract_launch_flags("antigravity", argv_map.get(item["pid"])),
    }
    if item.get("fromHint") and item["sessionId"]:
        entry["fromHint"] = True
    result[pane] = entry
print(json.dumps(result))
`

const remoteHarnessTypes = new Set<NonNullable<Session['agentType']>>([
  'claude',
  'claude-rp',
  'codex',
  'antigravity',
])

/** Run the optional read-only probe after the existing batched captures. */
export function remoteHarnessProbeCommand(
  marker: string,
  paneKeys: Iterable<string>,
  codexIds: Record<string, string> = {},
  agyIds: Record<string, string> = {},
  codexPrefixes: Record<string, string> = {},
): string {
  const keys = shellQuote(JSON.stringify([...new Set(paneKeys)]))
  return `if command -v python3 >/dev/null 2>&1; then printf '%s\\n' ${shellQuote(marker)}; ` +
    `tmux -u list-windows -a -F '#{pid}:#{window_id}:#{pane_pid}' | python3 -c ${shellQuote(harnessProbe)} ${keys} ${shellQuote(JSON.stringify(codexIds))} ${shellQuote(JSON.stringify(agyIds))} ${shellQuote(JSON.stringify(codexPrefixes))} 2>/dev/null || true; fi`
}

const fullUuidRe = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

export function applyRemoteHarnessMetadata(
  sessions: Session[],
  paneKeys: Map<string, string>,
  payload: string,
  expectedCodexIds?: Record<string, string>,
): void {
  let identities: Record<string, unknown>
  try {
    identities = JSON.parse(payload)
  } catch {
    return
  }
  if (!identities || typeof identities !== 'object') return

  const prefixClaimPanes = new Map<string, Set<string>>()
  for (const session of sessions) {
    if (session.agentType !== 'codex') continue
    const pane = paneKeys.get(session.id)
    if (!pane || !Object.hasOwn(identities, pane)) continue
    const entry = identities[pane]
    if (!entry || typeof entry !== 'object') continue
    const { sessionId, resolvedFromPrefix } = entry as {
      sessionId?: unknown
      resolvedFromPrefix?: unknown
    }
    if (typeof resolvedFromPrefix === 'string' && typeof sessionId === 'string' && fullUuidRe.test(sessionId)) {
      const normalizedId = sessionId.toLowerCase()
      let owners = prefixClaimPanes.get(normalizedId)
      if (!owners) {
        owners = new Set()
        prefixClaimPanes.set(normalizedId, owners)
      }
      owners.add(pane)
    }
  }

  for (const session of sessions) {
    const pane = paneKeys.get(session.id)
    if (!pane || !Object.hasOwn(identities, pane) ||
        (session.agentType && !remoteHarnessTypes.has(session.agentType))) continue
    const entry = identities[pane]
    if (entry !== null && typeof entry !== 'object') continue
    const { agentType, sessionId, resolvedFromPrefix, lastResponseAt, launchFlags, fromHint } = (entry ?? {}) as {
      agentType?: unknown
      sessionId?: unknown
      resolvedFromPrefix?: unknown
      lastResponseAt?: unknown
      launchFlags?: unknown
      fromHint?: unknown
    }
    const detectedType = typeof agentType === 'string' && remoteHarnessTypes.has(agentType as NonNullable<Session['agentType']>)
      ? agentType as NonNullable<Session['agentType']>
      : undefined
    if (detectedType && session.agentType && session.agentType !== detectedType) continue
    const expectedCodexId = expectedCodexIds?.[pane]
    const matchedExpectedCodex =
      !session.agentType &&
      !detectedType &&
      typeof expectedCodexId === 'string' &&
      typeof sessionId === 'string' &&
      sessionId === expectedCodexId
    session.agentType ??= detectedType ?? (matchedExpectedCodex ? 'codex' : 'claude')
    if (Array.isArray(launchFlags)) {
      const cleaned = launchFlags
        .filter((token): token is string => typeof token === 'string' && token.length > 0 && token.length <= 256 && !token.includes("\0") && !/[\r\n]/.test(token))
        .slice(0, 24)
      session.harnessLaunchFlags = cleaned
    }
    const validResponseAt = typeof lastResponseAt === 'string' && Number.isFinite(Date.parse(lastResponseAt))
      ? lastResponseAt
      : undefined
    if (session.agentType === 'codex') {
      const canAdoptFromPrefix =
        typeof resolvedFromPrefix === 'string' &&
        typeof session.codexFooterShortId === 'string' &&
        resolvedFromPrefix.toLowerCase() === session.codexFooterShortId.toLowerCase() &&
        typeof sessionId === 'string' &&
        fullUuidRe.test(sessionId) &&
        sessionId.toLowerCase().startsWith(resolvedFromPrefix.toLowerCase() + '-') &&
        (prefixClaimPanes.get(sessionId.toLowerCase())?.size ?? 0) <= 1
      if (canAdoptFromPrefix) {
        session.codexFooterSessionId = sessionId
        session.liveAgentSessionId = sessionId
        session.agentSessionId = sessionId
        session.lastResponseAt = validResponseAt
        continue
      }
      if (matchedExpectedCodex) {
        session.agentSessionId = sessionId
      }
      if (session.agentSessionId !== sessionId) continue
    }
    if (typeof sessionId !== 'string' || !fullUuidRe.test(sessionId)) continue
    const changed = session.agentSessionId !== sessionId
    session.agentSessionId = sessionId
    if (session.agentType === 'claude' || session.agentType === 'claude-rp' ||
        (session.agentType === 'antigravity' && fromHint !== true)) {
      session.liveAgentSessionId = sessionId
    }
    if (validResponseAt) {
      session.lastResponseAt = validResponseAt
    } else if (changed) {
      session.lastResponseAt = undefined
    }
  }
}
