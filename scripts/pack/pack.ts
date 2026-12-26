// Packs the wallet into one Windows program: dist/LMEOW-Wallet-win-x64.exe.
// Run from the project folder: node scripts/pack/pack.ts
// It downloads nothing. It uses this computer's node.exe, esbuild from node_modules and the
// Win32 resource calls through Windows PowerShell. Steps and reasons are in scripts/pack/README.md.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SKIN_FILES } from '../../src/skin/skin.ts';
import { UI_FILES } from '../../src/wallet/server.ts';
import { bundleWallet, macNodeTars, macSumsFile, makeBlob, writeMacInput } from './blob.ts';
import { LANG_EN_US, iconGroup, renderIcon, versionInfo } from './icon.ts';
import { putResource, RESOURCE_NAME, updateResources } from './inject.ts';
import type { ResourceOp } from './inject.ts';
import { PackError, RT_GROUP_ICON, RT_ICON, RT_RCDATA, RT_VERSION, SUBSYSTEM_WINDOW, flipFuse, fuseCount, listResources, setChecksum, setSubsystem, stripSignature, subsystemOf } from './pe.ts';

const ROOT = resolve(import.meta.dirname, '..', '..');
const DIST = join(ROOT, 'dist');
export const EXE_NAME = 'LMEOW-Wallet-win-x64.exe';
// The last part is the build number in build.json. Raise that number for every wallet that is published.
const BUILD: number = JSON.parse(readFileSync(join(ROOT, 'scripts', 'pack', 'build.json'), 'utf8')).build;
export const APP_VERSION: [number, number, number, number] = [1, 1, 0, BUILD];
// The cat the icon is drawn from, and what Windows shows as the program's name.
const ICON_SOURCE = join(ROOT, 'scripts', 'pack', 'lmeow-cat.png');
// A settings file for OpenSSL that names a random generator which does not exist. A Node that reads it
// has no random numbers and stops at its start.
const BROKEN_OPENSSL = 'nodejs_conf = nodejs_init\n\n[nodejs_init]\nrandom = random_sect\n\n[random_sect]\nrandom = NO-SUCH-GENERATOR\n';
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
    await bundleWallet(ROOT, bundle);
    log(`bundle ${readFileSync(bundle).length} bytes`);

    const blob = join(work, 'wallet.blob');
    makeBlob(work, 'wallet.cjs', 'wallet.blob', assets());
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

    // The help prints and ends before the wallet touches a folder or a port. All three folders are named
    // here all the same, so a program that was packed wrongly could not reach the real ones.
    const env = { ...process.env, LMEOW_WALLET_HOME: join(work, 'home'), LMEOW_WALLET_INSTALL_DIR: join(work, 'install'), LMEOW_WALLET_SHORTCUT_DIR: join(work, 'shortcuts') };
    const help = execFileSync(exe, ['--help'], { encoding: 'utf8', env });
    if (!help.includes(`${EXE_NAME} <command>`)) throw new PackError('The packed program did not print the wallet help.');
    // A settings file for OpenSSL that the environment names must not reach the wallet. A plain Node
    // stops at its start with this one. That is tried first, because a file that stops nothing would
    // show nothing.
    const broken = join(work, 'broken-openssl.cnf');
    writeFileSync(broken, BROKEN_OPENSSL);
    const withBroken = { ...env, OPENSSL_CONF: broken };
    if (spawnSync(process.execPath, ['-e', '0'], { env: withBroken, stdio: 'ignore' }).status === 0) throw new PackError('The broken OpenSSL settings file does not stop a plain Node, so the check with it shows nothing.');
    const again = spawnSync(exe, ['--help'], { encoding: 'utf8', env: withBroken });
    if (again.status !== 0 || again.stdout !== help) throw new PackError('The packed program read the OpenSSL settings file that the environment names.');
    // Node options that the environment names must not reach the wallet either. These two load a script
    // and open the debugger. A plain Node does both, and that is tried first.
    const mark = join(work, 'loaded.txt');
    const loader = join(work, 'loader.cjs');
    writeFileSync(loader, `require('node:fs').writeFileSync(${JSON.stringify(mark)}, 'x');\n`);
    const withOptions = { ...env, NODE_OPTIONS: `--require=${loader.replaceAll('\\', '/')} --inspect=127.0.0.1:0` };
    const control = spawnSync(process.execPath, ['-e', '0'], { encoding: 'utf8', env: withOptions });
    if (!existsSync(mark) || !control.stderr.includes('Debugger listening')) throw new PackError('The Node options of the check do nothing on a plain Node, so the check with them shows nothing.');
    rmSync(mark);
    const third = spawnSync(exe, ['--help'], { encoding: 'utf8', env: withOptions });
    if (third.status !== 0 || third.stdout !== help || existsSync(mark) || third.stderr.includes('Debugger')) throw new PackError('The packed program took Node options from the environment.');
    // Node options on the command line must not reach Node either, because a link can start the wallet with an
    // argument. The wallet reads them as its own: it prints its help or says that it does not know them.
    // A Node that took --inspect-brk would wait for a debugger without end, so this start has a time limit.
    const fourth = spawnSync(exe, ['--inspect=127.0.0.1:0', '--inspect-brk=127.0.0.1:0', `--require=${loader}`, '--help'], { encoding: 'utf8', env, timeout: 30_000 });
    const answered = (fourth.status === 0 && fourth.stdout === help) || (fourth.status === 1 && fourth.stderr.includes('--inspect=127.0.0.1:0 needs a value.'));
    if (!answered || existsSync(mark) || `${fourth.stdout}${fourth.stderr}`.includes('Debugger')) throw new PackError('The packed program took Node options from the command line.');
    log('the packed program prints its help, also with a broken OpenSSL settings file and with Node options in the environment, and takes no Node options from the command line');

    mkdirSync(DIST, { recursive: true });
    const target = join(DIST, EXE_NAME);
    renameSync(exe, target);
    const sha256 = createHash('sha256').update(done).digest('hex');
    writeFileSync(join(DIST, 'SHA256SUMS.txt'), `${sha256} *${EXE_NAME}\n`);
    // The download script reads the build number from here and checks that it is about this program.
    writeFileSync(join(DIST, 'BUILD.json'), `${JSON.stringify({ build: BUILD, sha256 })}\n`);
    log(`${target} ${done.length} bytes sha256 ${sha256}`);
    return { exe: target, size: done.length, sha256 };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  // --mac-input writes only the folder that goes to the Mac build machine, dist/mac-input. It needs
  // --node-arm64 <file> and --node-x64 <file>, the two official Node tarballs for macOS, and
  // --sums <file>, the official SHASUMS256.txt of that Node version.
  const job = process.argv.includes('--mac-input')
    ? Promise.resolve().then(() => writeMacInput({ root: ROOT, out: join(DIST, 'mac-input'), version: APP_VERSION, assets: assets(), icon: ICON_SOURCE, nodeTars: macNodeTars(process.argv.slice(2)), sums: macSumsFile(process.argv.slice(2)) }))
    : pack();
  job.catch((e) => {
    console.error(e instanceof PackError ? e.message : e);
    process.exitCode = 1;
  });
}
