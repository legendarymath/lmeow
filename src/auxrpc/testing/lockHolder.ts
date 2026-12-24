// Takes the data folder lock in a process of its own and holds it until killed. Used by
// release.test.ts only, to show the lock comes free when its holder dies.
import { lockFolder } from '../lock.ts';

lockFolder(process.argv[2]);
console.log('locked');
setInterval(() => undefined, 60_000);
