// The part of the pack that is the same for every system: the bundle, the blob Node runs, and the
// folder that goes to the Mac build machine. That folder holds the finished programs for both kinds of
// Mac and no source file. The Mac only signs them, puts the app together, zips it and tests it.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { brotliCompressSync, constants } from 'node:zlib';
import { build } from 'esbuild';
import { entitlementsPlist, infoPlist, nodeInTar, nodeTarName } from './mac/app.ts';
import { makeIcns } from './mac/icns.ts';
import { makeUnsigned } from './mac/inject-macho.ts';
import { ARCHS, BLOB_FILE, ENTITLEMENTS_FILE, ICON_FILE, MANIFEST_FILE, MANIFEST_FORMAT, OWN_FILE, PART_BYTES, PLIST_FILE, checkPinned, partName, readMacInput, readPins } from './mac/input.ts';
import type { Manifest, ProgramInfo } from './mac/input.ts';
import type { MacArch } from './mac/macho.ts';
import { describeChange, looksLoadable } from './mac/loadable.ts';
import { fileFromTar } from './mac/node-tar.ts';
import { checkSums, holdsVersion } from './mac/sums.ts';
import { PackError } from './pe.ts';

export const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

// Packs one entry file and everything it imports into `outfile`.
export async function bundleWallet(root: string, outfile: string, entry = 'src/wallet/main.ts'): Promise<void> {
  const result = await build({
    absWorkingDir: root,
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    logLevel: 'silent',
  });
  // import.meta is empty in a CommonJS bundle. Only the from-source branch of src/wallet/files.ts
  // reads it, and that branch never runs in the packed program.
  for (const w of result.warnings) {
    const file = w.location?.file.replace(/\\/g, '/') ?? '';
    if (!(w.id === 'empty-import-meta' && file === 'src/wallet/files.ts')) throw new PackError(`esbuild warned: ${w.text} in ${file}`);
  }
}

// The file that is always empty. Windows and macOS name it differently, so each system gets a blob of
// its own. Never the macOS name on Windows: there it would be a normal path that others may create.
export const WINDOWS_NULL = '\\\\.\\NUL';
export const MAC_NULL = '/dev/null';

export function seaConfig(main: string, output: string, assets: Record<string, string>, nullDevice: string = WINDOWS_NULL): object {
  return {
    main,
    output,
    disableExperimentalSEAWarning: true,
    // Both are off, so the blob holds no machine code and no saved state of one computer.
    useSnapshot: false,
    useCodeCache: false,
    // Without this another program of the same person can switch on Node's debugger in the running
    // wallet and read its memory through it.
    // The second one: Node reads the file that OPENSSL_CONF names before any wallet code runs, and such
    // a file can load a module into the wallet. With this option Node reads the empty file in its place.
    execArgv: ['--disable-sigusr1', `--openssl-config=${nullDevice}`],
    // NODE_OPTIONS does not reach the packed program, so it cannot load other code into it.
    execArgvExtension: 'none',
    assets,
  };
}

// Turns `main`, a file in the folder `work`, into the blob `output` in the same folder.
export function makeBlob(work: string, main: string, output: string, assets: Record<string, string>, nullDevice: string = WINDOWS_NULL): Buffer {
  const config = join(work, 'sea.json');
  writeFileSync(config, JSON.stringify(seaConfig(main, output, assets, nullDevice)));
  execFileSync(process.execPath, ['--experimental-sea-config', config], { cwd: work, stdio: 'pipe' });
  return readFileSync(join(work, output));
}

export interface MacInputOptions {
  root: string;
  out: string;
  version: readonly number[];
  assets: Record<string, string>;
  icon: string;
  // The official Node tarball for each processor, as it lies on nodejs.org.
  nodeTars: Record<MacArch, string>;
  // The official list SHASUMS256.txt of the same Node version.
  sums: string;
  entry?: string;
  // Only tests give other pins and other sizes.
  pins?: Record<string, string>;
  partBytes?: number;
  log?: (line: string) => void;
}

// The arguments of part one: --mac-input --node-arm64 <file> --node-x64 <file> --sums <file>
const macArguments = (argv: string[]) =>
  parseArgs({ args: argv, options: { 'mac-input': { type: 'boolean' }, 'node-arm64': { type: 'string' }, 'node-x64': { type: 'string' }, sums: { type: 'string' } } }).values;

export function macSumsFile(argv: string[]): string {
  const { sums } = macArguments(argv);
  if (!sums) throw new PackError('--sums is missing. Name the official SHASUMS256.txt of the pinned Node version.');
  return resolve(sums);
}

export function macNodeTars(argv: string[]): Record<MacArch, string> {
  const values = macArguments(argv);
  const need = (arch: MacArch): string => {
    const file = values[`node-${arch}`];
    if (!file) throw new PackError(`--node-${arch} is missing. Name the official Node tarball for macOS on ${arch}.`);
    return resolve(file);
  };
  return { arm64: need('arm64'), x64: need('x64') };
}

// Brotli at this level uses no special code of one processor, so the same Node gives the same bytes.
function compress(b: Buffer): Buffer {
  return brotliCompressSync(b, {
    params: { [constants.BROTLI_PARAM_QUALITY]: 9, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: b.length },
  });
}

// The rules of macOS for a program it starts, asked here, because a Mac would only say no at the end.
function check(what: string, program: Buffer): void {
  try {
    looksLoadable(program);
  } catch (e) {
    throw e instanceof PackError ? new PackError(`${what} does not pass the check. ${e.message} Nothing was written.`) : e;
  }
}

// Writes the folder for the Mac build machine: the unsigned programs, the icon, the two texts, the
// blob, and a list with the SHA-256 of each of them and of everything they were made from.
export async function writeMacInput(o: MacInputOptions): Promise<Manifest> {
  const log = o.log ?? console.log;
  const pins = o.pins ?? readPins(readFileSync(join(import.meta.dirname, 'mac', 'pins.env'), 'utf8'));
  if (process.version !== pins.NODE_VERSION) throw new PackError(`This is Node ${process.version} and the pinned Node is ${pins.NODE_VERSION}. The blob and the program must come from the same one.`);
  const version = o.version.join('.');
  checkSums(readFileSync(o.sums, 'utf8'), pins, readFileSync(process.execPath));
  const nodes = ARCHS.map((arch) => {
    const name = nodeTarName(pins.NODE_VERSION, arch);
    const tar = readFileSync(o.nodeTars[arch]);
    checkPinned(name, tar, pins[`NODE_${arch.toUpperCase()}_SHA256`]);
    return { arch, name, tar };
  });
  const strange = existsSync(o.out) ? readdirSync(o.out).find((f) => !OWN_FILE.test(f)) : undefined;
  if (strange) throw new PackError(`${o.out} holds ${strange}, which this build did not make. Move it away first.`);

  const work = mkdtempSync(join(tmpdir(), 'lmeow-blob-'));
  try {
    const bundle = join(work, 'wallet.cjs');
    await bundleWallet(o.root, bundle, o.entry);
    const blob = makeBlob(work, 'wallet.cjs', BLOB_FILE, o.assets, MAC_NULL);
    const picture = readFileSync(o.icon);
    const inputs: Record<string, string> = { 'wallet.cjs': sha256(readFileSync(bundle)) };
    for (const name of Object.keys(o.assets).sort()) inputs[name] = sha256(readFileSync(o.assets[name]));
    inputs['icon picture'] = sha256(picture);

    const files: Record<string, Buffer> = {
      [BLOB_FILE]: blob,
      [ICON_FILE]: makeIcns(picture),
      [PLIST_FILE]: Buffer.from(infoPlist(version)),
      [ENTITLEMENTS_FILE]: Buffer.from(entitlementsPlist()),
    };
    const programs = {} as Record<MacArch, ProgramInfo>;
    const partBytes = o.partBytes ?? PART_BYTES;
    for (const { arch, name, tar } of nodes) {
      const node = fileFromTar(tar, nodeInTar(pins.NODE_VERSION, arch));
      if (!holdsVersion(node, pins.NODE_VERSION)) throw new PackError(`The program in ${name} does not hold the text ${pins.NODE_VERSION}. The build stops.`);
      inputs[name] = sha256(tar);
      inputs[nodeInTar(pins.NODE_VERSION, arch)] = sha256(node);
      // Node is asked first. So a rule that is wrong itself does not look like a fault of the injector.
      check(`The official Node program for ${arch}`, node);
      const program = makeUnsigned(node, blob, arch);
      check(`The wallet program for ${arch}`, program);
      for (const line of describeChange(node, program)) log(`${arch}: ${line}`);
      const packed = compress(program);
      const parts: string[] = [];
      for (let at = 0; at < packed.length; at += partBytes) {
        const part = partName(arch, parts.length + 1);
        parts.push(part);
        files[part] = packed.subarray(at, at + partBytes);
      }
      if (parts.length > 99) throw new PackError('The program would need more than 99 parts.');
      programs[arch] = { size: program.length, sha256: sha256(program), packedSha256: sha256(packed), parts };
      log(`unsigned program for ${arch}, ${program.length} bytes, sha256 ${programs[arch].sha256}`);
    }
    const manifest: Manifest = {
      format: MANIFEST_FORMAT,
      node: process.version,
      version,
      files: Object.fromEntries(Object.keys(files).map((f) => [f, sha256(files[f])])),
      programs,
      inputs,
    };
    const text = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
    mkdirSync(o.out, { recursive: true });
    // Files of an earlier run go away first. The list comes last, so a run that broke off has none.
    for (const f of readdirSync(o.out)) if (OWN_FILE.test(f)) rmSync(join(o.out, f));
    for (const f of Object.keys(files)) writeFileSync(join(o.out, f), files[f]);
    writeFileSync(join(o.out, MANIFEST_FILE), text);
    // What lies on the disk is read back the way the Mac will read it.
    const back = readMacInput(o.out);
    for (const arch of ARCHS) back.program(arch);
    log(`Write the next line down in a place outside the build folders of this computer, and give it to the check of the finished zip after --manifest. It is the SHA-256 of ${MANIFEST_FILE}.`);
    log(sha256(text));
    return manifest;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
