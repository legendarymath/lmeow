// Takes one file out of an official Node tarball, without a tool and without writing anything.
// The tarball itself is compared with its pinned sum before this reads it.
// A tarball can name an entry in several ways: in its own header, or in a record that stands before it.
// This follows the records the way tar does. Where two versions of tar would differ, it refuses.
import { gunzipSync } from 'node:zlib';
import { PackError } from '../pe.ts';

const BLOCK = 512;

const no = (why: string): never => {
  throw new PackError(`The Node tarball is refused. ${why}`);
};

function unpack(tarGz: Buffer): Buffer {
  try {
    return gunzipSync(tarGz);
  } catch {
    return no('It is not packed with gzip, or it is broken.');
  }
}

// One pax record is a line "length key=value", and the length counts the whole line.
function paxRecords(b: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  for (let at = 0; at < b.length;) {
    const m = /^([1-9]\d{0,8}) ([^=\n]+)=/.exec(b.toString('utf8', at, at + 300));
    const end = m ? at + Number(m[1]) : 0;
    const start = m ? at + Buffer.byteLength(m[0]) : 0;
    if (!m || end > b.length || start >= end || b[end - 1] !== 0x0a) return no('It has a record that is broken.');
    if (m[2].startsWith('GNU.sparse') || m[2] === 'SCHILY.realsize') no(`It has the record ${m[2]}, which this build does not read.`);
    out.set(m[2], b.toString('utf8', start, end - 1));
    at = end;
  }
  return out;
}

// The name in the form the file system would use. A Mac takes large and small letters as the same.
function plainName(raw: string): string {
  const shown = JSON.stringify(raw);
  if (raw === '' || /[\0-\x1f]/.test(raw)) no(`It has an entry with the odd name ${shown}.`);
  if (raw.startsWith('/')) no(`The name ${shown} in it is absolute.`);
  const parts = raw.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.includes('..')) no(`The name ${shown} in it walks to another folder.`);
  return parts.join('/').toLowerCase();
}

export function fileFromTar(tarGz: Buffer, wanted: string): Buffer {
  const b = unpack(tarGz);
  if (b.length % BLOCK) no('It does not have whole blocks.');
  const text = (at: number, size: number): string => b.toString('latin1', at, at + size).replace(/\0.*$/s, '');
  const zero = (at: number): boolean => at + BLOCK <= b.length && b.subarray(at, at + BLOCK).every((x) => x === 0);
  const place = plainName(wanted);

  const found: { name: string; file: boolean; data: Buffer }[] = [];
  const shared = new Map<string, string>();
  // What stands before an entry and belongs to it: its own records, and a long name and link name.
  let own = new Map<string, string>();
  const long = new Map<string, string>();
  let at = 0;
  while (!zero(at)) {
    if (at + BLOCK > b.length) no('It has no true end.');
    const sum = text(at + 148, 8).trim();
    let real = 8 * 0x20;
    for (let i = 0; i < BLOCK; i++) if (i < 148 || i >= 156) real += b[at + i];
    if (!/^[0-7]+$/.test(sum) || parseInt(sum, 8) !== real) no('It has an entry with a wrong check sum.');
    const kind = b[at + 156] === 0 ? '0' : String.fromCharCode(b[at + 156]);
    const record = 'xgLK'.includes(kind);
    const octal = text(at + 124, 12).trim();
    if (!/^[0-7]+$/.test(octal)) no('It has an entry with a broken size.');
    let size = parseInt(octal, 8);
    const said = record ? undefined : (own.get('size') || shared.get('size'));
    if (said !== undefined && said !== '') {
      if (!/^\d{1,15}$/.test(said)) no('It has a record with a broken size.');
      size = Number(said);
    }
    const start = at + BLOCK;
    if (start + size > b.length) no('It is cut off.');
    const data = b.subarray(start, start + size);
    at = start + Math.ceil(size / BLOCK) * BLOCK;

    if (kind === 'x') {
      if (own.size) no('It has two records for one entry.');
      own = paxRecords(data);
    } else if (kind === 'g') {
      for (const [k, v] of paxRecords(data)) shared.set(k, v);
    } else if (record) {
      if (long.has(kind)) no('It has two long names for one entry.');
      long.set(kind, data.toString('utf8').replace(/\0.*$/s, ''));
    } else {
      if (!'0125'.includes(kind)) no(`It has an entry of the kind ${JSON.stringify(kind)}, which this build does not read.`);
      const head = start - BLOCK;
      // Only this form of the header has the first part of a long name in it.
      const prefix = b.toString('latin1', head + 257, head + 263) === 'ustar\0' ? text(head + 345, 155) : '';
      const plain = prefix ? `${prefix}/${text(head, 100)}` : text(head, 100);
      const pax = own.get('path') || shared.get('path');
      if (pax && long.has('L')) no('It gives one entry two names.');
      const name = pax || long.get('L') || plain;
      if (kind !== '0' && size > 0) no(`The entry ${JSON.stringify(name)} is no file and holds bytes.`);
      const folder = kind === '5' || (kind === '0' && name.endsWith('/'));
      const path = plainName(name);
      if (path === place) found.push({ name, file: kind === '0' && !folder, data });
      // A link in the place of a folder would lead the file to another place.
      if (!folder && place.startsWith(`${path}/`)) no(`${JSON.stringify(name)} in it is not a folder.`);
      own = new Map();
      long.clear();
    }
  }
  if (own.size || long.size) no('Its last records belong to no file.');
  if (at + BLOCK >= b.length) no('It has no true end.');
  if (!zero(at + BLOCK)) no('It has a single empty block in the middle, and readers differ about what follows.');
  if (b.subarray(at).some((x) => x !== 0)) no('It has something after its end.');
  if (found.length !== 1) no(`It holds ${wanted} ${found.length} times, not once.`);
  if (!found[0].file || found[0].name !== wanted) no(`${JSON.stringify(found[0].name)} in it is not a plain file with the name ${wanted}.`);
  return found[0].data;
}
