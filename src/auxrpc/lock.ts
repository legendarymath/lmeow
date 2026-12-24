// One process per data folder. What decides is a lock of the operating system: SQLite's exclusive
// lock on the small file bridge.lock.sqlite, taken first and held for the life of the process. The
// system gives it back when the process ends in any way, so a dead holder never keeps the folder,
// also when its process id belongs to another program by now. The journal is locked the same way
// once it is open (records.ts).
// bridge.lock is a text file with the holder's process id and host name, for the message. A lock
// written by another host is never taken over: its process cannot be checked from here.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const LOCK_FILE = 'bridge.lock';
export const SYSTEM_LOCK_FILE = 'bridge.lock.sqlite';

export class FolderLocked extends Error {}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists and belongs to someone else.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

interface Holder {
  pid: number;
  // null for a file written before the host name was added. It counts as this host.
  host: string | null;
}

// The holder as the file names it. The host name is shown only as a fixed-size hex digest, so
// the file's own text never reaches a message.
function holder(file: string): Holder | null {
  try {
    const [p, h] = readFileSync(file, 'utf8').trim().split(' ');
    const pid = Number(p);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    return { pid, host: h === undefined ? null : h };
  } catch {
    return null;
  }
}

function ownHost(): string {
  return Buffer.from(hostname(), 'utf8').toString('hex').slice(0, 128);
}

function ours(h: Holder | null): boolean {
  return h !== null && h.pid === process.pid && h.host === ownHost();
}

// The operating system's exclusive lock on one SQLite file, or null when another process, or
// another part of this one, holds it. It is held until the connection closes.
function systemLock(file: string): DatabaseSync | null {
  const db = new DatabaseSync(file, { timeout: 0 });
  try {
    db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;');
    return db;
  } catch (e) {
    db.close();
    if (/locked|busy/i.test((e as Error).message)) return null;
    throw e;
  }
}

// Whether a process holds the journal itself. A bridge from before bridge.lock.sqlite does.
function journalHeld(dir: string): boolean {
  const file = join(dir, 'auxrpc.sqlite');
  if (!existsSync(file)) return false;
  const db = systemLock(file);
  if (db === null) return true;
  db.exec('COMMIT');
  db.close();
  return false;
}

function young(file: string): boolean {
  try {
    return Date.now() - statSync(file).mtimeMs < 10_000;
  } catch {
    return false;
  }
}

export interface FolderLock {
  release(): void;
}

export function lockFolder(dir: string): FolderLock {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, LOCK_FILE);
  const system = systemLock(join(dir, SYSTEM_LOCK_FILE));
  try {
    const h = existsSync(file) ? holder(file) : null;
    if (h !== null && h.host !== null && h.host !== ownHost()) {
      throw new FolderLocked(`The data folder ${dir} is locked by process ${h.pid} of another computer. Keep the data folder on a local disk. Nothing was started.`);
    }
    if (system === null) {
      throw new FolderLocked(`Another bridge or release command${h === null ? '' : `, process ${h.pid},`} uses the data folder ${dir}. Stop it first. Nothing was started.`);
    }
    if (existsSync(file)) {
      // The system lock is ours, so no bridge of this version holds the folder. The file is left
      // from a process that died, or belongs to an older bridge. That one holds the journal.
      if (h !== null && alive(h.pid) && journalHeld(dir)) {
        throw new FolderLocked(`Another bridge or release command, process ${h.pid}, uses the data folder ${dir}. Stop it first. Nothing was started.`);
      }
      // A lock with no id yet belongs to an older bridge that is writing it now, unless it is old.
      if (h === null && young(file)) {
        throw new FolderLocked(`Another process is taking the lock of the data folder ${dir} at this moment. Nothing was started.`);
      }
      unlinkSync(file);
    }
    const fd = openSync(file, 'wx');
    writeSync(fd, `${process.pid} ${ownHost()}`);
    closeSync(fd);
  } catch (e) {
    system?.close();
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new FolderLocked(`Another process is taking the lock of the data folder ${dir} at this moment. Nothing was started.`);
    throw e;
  }
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    process.off('exit', release);
    // The text file first, while the system lock still keeps every other process out.
    if (ours(holder(file))) {
      try {
        unlinkSync(file);
      } catch {
        // Already gone.
      }
    }
    system.close();
  };
  process.on('exit', release);
  return { release };
}
