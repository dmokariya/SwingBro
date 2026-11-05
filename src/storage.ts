import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname, join } from "path";

// All persistent state lives in one directory. Files may hold an access token,
// so writes are 0600, the directory is created 0700, and a corrupt JSON file is
// quarantined (renamed) rather than silently replaced by the fallback — the old
// behaviour discarded the corrupt bytes before anyone could inspect them, and
// the next write permanently destroyed whatever history they held.
export const DATA_DIR = join(process.env.HOME || "/tmp", ".swingbro");

// Backups live outside ~/.swingbro so a lost or wiped state directory can still
// be recovered. Keep them with the other trading apps' backups under
// ~/Documents/TradingBackups/<App> rather than next to the live state.
export const BACKUP_DIR =
  process.env.SWINGBRO_BACKUP_DIR ||
  join(process.env.HOME || "/tmp", "Documents", "TradingBackups", "SwingBro");

export function dataFile(name: string): string {
  return join(DATA_DIR, name);
}

export function backupFile(name: string): string {
  return join(BACKUP_DIR, name);
}

export function readJson<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback;
  let raw: string;
  try {
    raw = readFileSync(file, "utf-8");
  } catch {
    return fallback;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    // Quarantine for post-mortem instead of deleting: a truncated ledger or
    // candidates file is a bug worth diagnosing, not noise to discard.
    try {
      renameSync(file, `${file}.corrupt-${Date.now()}`);
      console.error(`Corrupt JSON in ${file}; quarantined alongside it.`);
    } catch {
      /* fall through: the fallback is all we can do */
    }
    return fallback;
  }
}

export function writeJson(file: string, data: unknown): void {
  const dir = dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });

  // Write to a temp file and rename, so a crash mid-write can never leave a
  // truncated JSON file that then fails to parse on the next read.
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}
