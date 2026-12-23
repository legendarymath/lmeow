import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getAsset, isSea } from 'node:sea';

// The bytes of a file the program ships, named by its path under src, such as wallet/ui/app.js.
// From source it is read from disk. In the packed program it comes from the program's own assets,
// which scripts/pack/pack.ts puts in under the same names.
export function shippedFile(name: string): Buffer {
  if (isSea()) return Buffer.from(getAsset(name));
  return readFileSync(join(import.meta.dirname, '..', ...name.split('/')));
}
