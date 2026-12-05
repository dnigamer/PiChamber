import { readFile } from 'node:fs/promises';

// `/proc/<pid>/stat` field 22 counts clock ticks since boot and `/proc/stat`'s
// `btime` is the boot time in seconds since the epoch. Linux exposes no
// runtime API for CLK_TCK, and every mainstream target (x86_64, arm64, riscv,
// ppc64le) uses 100.
const CLOCK_TICKS_PER_SECOND = 100;

const parseWrittenAt = (writtenAt) => {
  if (typeof writtenAt === 'number' && Number.isFinite(writtenAt)) return writtenAt;
  if (typeof writtenAt === 'string' && writtenAt.length > 0) {
    const parsed = Date.parse(writtenAt);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
};

const readStartMs = async (pid) => {
  const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
  const boot = /^btime (\d+)$/m.exec(await readFile('/proc/stat', 'utf8'));
  if (!boot) return null;
  // The command name (field 2) can hold spaces and parentheses, so fields are
  // counted from the last ')': fields[0] is the state (field 3), fields[19]
  // the start time (field 22).
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  if (fields[0] === 'Z' || fields[0] === 'X') return 'gone';
  const ticks = Number(fields[19]);
  if (!Number.isFinite(ticks)) return null;
  return (Number(boot[1]) + ticks / CLOCK_TICKS_PER_SECOND) * 1000;
};

/**
 * Can we prove that `pid` no longer belongs to the process that wrote a record?
 *
 * `kill(pid, 0)` answers "is some process holding this pid", which is not the
 * same question as "is the process I recorded still running": Linux reuses
 * pids, and the process that inherits one is usually unrelated and long-lived
 * (a browser renderer, a build). A record that trusts bare liveness keeps
 * believing in a process that is gone, and every later daemon start or session
 * open that reads it fails with `DAEMON_UNAVAILABLE` / `SESSION_IN_USE` until
 * somebody deletes the file by hand.
 *
 * A writer always starts before it writes, so a live pid that started after the
 * record was written cannot be the writer. Pass that write time as `writtenAt`
 * (the record's own timestamp, or the file's mtime).
 *
 * Answers false whenever the question cannot be settled — another platform, an
 * unreadable `/proc`, an unusable timestamp — so a caller keeps its current
 * behaviour instead of stealing a record it cannot judge.
 */
export const recordedPidLooksReused = async (
  pid,
  writtenAt,
  { platform = process.platform, slackMs = 5_000 } = {},
) => {
  if (!Number.isInteger(pid) || pid <= 0 || platform !== 'linux') return false;
  const reference = parseWrittenAt(writtenAt);
  if (reference === null) return false;
  try {
    const startedAtMs = await readStartMs(pid);
    // A zombie owns the pid but runs nothing: it cannot be the writer.
    if (startedAtMs === 'gone') return true;
    if (startedAtMs === null) return false;
    return startedAtMs > reference + slackMs;
  } catch {
    return false;
  }
};
