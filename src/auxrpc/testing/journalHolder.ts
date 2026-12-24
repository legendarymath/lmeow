// Opens the journal of a data folder in a process of its own, as the bridge does, and holds it
// until killed. With `lock` it takes the folder lock first. Prints `held`, or `refused` and the
// first words of the reason. Used by release.test.ts only.
import { FolderLocked, lockFolder } from '../lock.ts';
import { Records } from '../records.ts';

const [dir, mode] = process.argv.slice(2);
try {
  if (mode === 'lock') lockFolder(dir);
  new Records(dir);
  console.log('held');
  setInterval(() => undefined, 60_000);
} catch (e) {
  console.log(e instanceof FolderLocked ? `refused ${(e as Error).message.slice(0, 40)}` : `error ${(e as Error).message}`);
  process.exit(3);
}
