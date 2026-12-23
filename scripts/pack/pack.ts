// Packs the wallet into one Windows program: dist/LMEOW-Wallet-win-x64.exe.
// Run from the project folder: node scripts/pack/pack.ts
// It downloads nothing. It uses this computer's node.exe, esbuild from node_modules and the
// Win32 resource calls through Windows PowerShell. Steps and reasons are in scripts/pack/README.md.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { SKIN_FILES } from '../../src/skin/skin.ts';
import { UI_FILES } from '../../src/wallet/server.ts';
import { LANG_EN_US, iconGroup, renderIcon, versionInfo } from './icon.ts';
import { putResource, RESOURCE_NAME, updateResources } from './inject.ts';
import type { ResourceOp } from './inject.ts';
import { PackError, RT_GROUP_ICON, RT_ICON, RT_RCDATA, RT_VERSION, SUBSYSTEM_WINDOW, flipFuse, fuseCount, listResources, setChecksum, setSubsystem, stripSignature, subsystemOf } from './pe.ts';

const ROOT = resolve(import.meta.dirname, '..', '..');
const DIST = join(ROOT, 'dist');
export const EXE_NAME = 'LMEOW-Wallet-win-x64.exe';
export const APP_VERSION: [number, number, number, number] = [1, 1, 0, 0];
// The cat the icon is drawn from, and what Windows shows as the program's name.
const ICON_SOURCE = join(ROOT, 'scripts', 'pack', 'lmeow-cat.png');
export const VERSION_TEXT: Record<string, string> = {
  CompanyName: 'LMEOW',
  FileDescription: 'LMEOW Wallet',
  FileVersion: APP_VERSION.join('.'),
  InternalName: 'LMEOW Wallet',
  OriginalFilename: EXE_NAME,
  ProductName: 'LMEOW Wallet',
  ProductVersion: APP_VERSION.join('.'),
};

// Node's own icon and version text come out, the wallet's go in.
export function brand(exe: string, work: string): void {
  const ops: ResourceOp[] = [];
  const pictures = renderIcon(ICON_SOURCE, work);
  pictures.forEach((p, i) => {
    const file = join(work, `icon-${p.size}.res`);
    writeFileSync(file, p.data);
    ops.push({ type: RT_ICON, name: i + 1, lang: LANG_EN_US, file });
  });
  const group = join(work, 'icon-group.res');
  writeFileSync(group, iconGroup(pictures.map((p, i) => ({ size: p.size, bytes: p.data.length, id: i + 1 }))));
  ops.push({ type: RT_GROUP_ICON, name: 1, lang: LANG_EN_US, file: group });
  const version = join(work, 'version.res');
  writeFileSync(version, versionInfo(VERSION_TEXT, APP_VERSION));
  ops.push({ type: RT_VERSION, name: 1, lang: LANG_EN_US, file: version });
  const mine = new Set(ops.map((o) => `${o.type}/${o.name}/${o.lang}`));
  const old: ResourceOp[] = [];
  for (const r of listResources(readFileSync(exe))) {
    if (typeof r.type !== 'number' || ![RT_ICON, RT_GROUP_ICON, RT_VERSION].includes(r.type)) continue;
    if (!mine.has(`${r.type}/${r.name}/${r.lang}`)) old.push({ type: r.type, name: r.name, lang: r.lang, file: null });
  }
  updateResources(exe, [...old, ...ops], join(work, 'resources.json'));
  const after = listResources(readFileSync(exe)).filter((r) => r.type === RT_ICON || r.type === RT_GROUP_ICON || r.type === RT_VERSION);
  if (after.length !== ops.length) throw new PackError(`The program should hold ${ops.length} icon and version resources and holds ${after.length}.`);
}

// Every file the packed program reads, by the name the program asks for, and where it comes from.
export function assets(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of UI_FILES) out[`wallet/ui/${f}`] = join(ROOT, 'src', 'wallet', 'ui', f);
  for (const f of Object.keys(SKIN_FILES)) out[`skin/${f}`] = join(ROOT, 'src', 'skin', ...f.split('/'));
  out['pack/build.json'] = join(ROOT, 'scripts', 'pack', 'build.json');
  return out;
}

export async function pack(log: (line: string) => void = console.log): Promise<{ exe: string; size: number; sha256: string }> {
  if (process.platform !== 'win32') throw new PackError('This script packs the Windows program and runs only on Windows.');
  const work = mkdtempSync(join(tmpdir(), 'lmeow-pack-'));
  try {
    const bundle = join(work, 'wallet.cjs');
    const result = await build({
      absWorkingDir: ROOT,
      entryPoints: ['src/wallet/main.ts'],
      outfile: bundle,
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
    log(`bundle ${readFileSync(bundle).length} bytes`);

    const config = join(work, 'sea.json');
    const blob = join(work, 'wallet.blob');
    writeFileSync(
      config,
      JSON.stringify({
        main: 'wallet.cjs',
        output: 'wallet.blob',
        disableExperimentalSEAWarning: true,
        useSnapshot: false,
        useCodeCache: false,
        // NODE_OPTIONS does not reach the packed program, so it cannot load other code into it.
        execArgvExtension: 'none',
        assets: assets(),
      }),
    );
    execFileSync(process.execPath, ['--experimental-sea-config', config], { cwd: work, stdio: 'pipe' });
    log(`blob ${readFileSync(blob).length} bytes`);

    const exe = join(work, EXE_NAME);
    copyFileSync(process.execPath, exe);
    const stripped = stripSignature(readFileSync(exe));
    if (fuseCount(stripped) !== 1) throw new PackError(`The fuse text is in node.exe ${fuseCount(stripped)} times, not once.`);
    writeFileSync(exe, stripped);
    log(`node.exe ${process.version} without its signature, ${stripped.length} bytes`);

    brand(exe, work);
    putResource(exe, blob, RT_RCDATA, RESOURCE_NAME);
    // A window program: a double click opens no black window. The wallet shows its own.
    const done = setChecksum(setSubsystem(flipFuse(readFileSync(exe)), SUBSYSTEM_WINDOW));
    if (subsystemOf(done) !== SUBSYSTEM_WINDOW) throw new PackError('The program is not marked as a window program.');
    writeFileSync(exe, done);

    const help = execFileSync(exe, ['--help'], { encoding: 'utf8', env: { ...process.env, LMEOW_WALLET_HOME: join(work, 'home') } });
    if (!help.includes(`${EXE_NAME} <command>`)) throw new PackError('The packed program did not print the wallet help.');

    mkdirSync(DIST, { recursive: true });
    const target = join(DIST, EXE_NAME);
    renameSync(exe, target);
    const sha256 = createHash('sha256').update(done).digest('hex');
    writeFileSync(join(DIST, 'SHA256SUMS.txt'), `${sha256} *${EXE_NAME}\n`);
    log(`${target} ${done.length} bytes sha256 ${sha256}`);
    return { exe: target, size: done.length, sha256 };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  pack().catch((e) => {
    console.error(e instanceof PackError ? e.message : e);
    process.exitCode = 1;
  });
}
