// The texts and argument lists of the Mac build, kept apart from the script that runs them so they
// can be tested on any system. Every program is named by its full path and gets a list of arguments.
import { posix } from 'node:path';
import { PackError } from '../pe.ts';
import type { MacArch } from './macho.ts';
import { FILE_MODE, FOLDER_MODE, PROGRAM_MODE } from './zip.ts';

export const APP_NAME = 'LMEOW Wallet';
export const BUNDLE_ID = 'org.lmeow.wallet';
export const ICON_NAME = 'lmeow.icns';
export const LINK_SCHEME = 'lmeow';
// The least macOS version Node 24 is built for. The build stops if the Node binary asks for a newer one.
export const MIN_MACOS = '13.5';

export const TOOL = {
  codesign: '/usr/bin/codesign',
  ditto: '/usr/bin/ditto',
};

export interface AppPaths {
  app: string;
  contents: string;
  plist: string;
  exe: string;
  icon: string;
}

export function appPaths(dir: string): AppPaths {
  const app = posix.join(dir, `${APP_NAME}.app`);
  const contents = posix.join(app, 'Contents');
  return {
    app,
    contents,
    plist: posix.join(contents, 'Info.plist'),
    exe: posix.join(contents, 'MacOS', APP_NAME),
    icon: posix.join(contents, 'Resources', ICON_NAME),
  };
}

// Everything the zip holds, in this order, and nothing else. Folders end in a slash.
const INSIDE = `${APP_NAME}.app/Contents/`;
export const ENTRY = {
  plist: `${INSIDE}Info.plist`,
  exe: `${INSIDE}MacOS/${APP_NAME}`,
  icon: `${INSIDE}Resources/${ICON_NAME}`,
  resources: `${INSIDE}_CodeSignature/CodeResources`,
};
export const BUNDLE: { name: string; mode: number }[] = [
  { name: `${APP_NAME}.app/`, mode: FOLDER_MODE },
  { name: INSIDE, mode: FOLDER_MODE },
  { name: ENTRY.plist, mode: FILE_MODE },
  { name: `${INSIDE}MacOS/`, mode: FOLDER_MODE },
  { name: ENTRY.exe, mode: PROGRAM_MODE },
  { name: `${INSIDE}Resources/`, mode: FOLDER_MODE },
  { name: ENTRY.icon, mode: FILE_MODE },
  { name: `${INSIDE}_CodeSignature/`, mode: FOLDER_MODE },
  { name: ENTRY.resources, mode: FILE_MODE },
];

export const zipName = (arch: MacArch): string => `LMEOW-Wallet-mac-${arch}.zip`;
export const sumsName = (arch: MacArch): string => `SHA256SUMS-mac-${arch}.txt`;
export const nodeTarName = (version: string, arch: MacArch): string => `node-${version}-darwin-${arch}.tar.gz`;
// Where the program is inside that tarball.
export const nodeInTar = (version: string, arch: MacArch): string => `node-${version}-darwin-${arch}/bin/node`;

// The wallet's version has four numbers, and the fourth is the build number of build.json. A Mac app
// keeps the two apart: the version a person reads and the build number.
export function macVersion(version: string): { short: string; build: string } {
  const m = /^(\d+\.\d+\.\d+)\.(\d+)$/.exec(version);
  if (!m) throw new PackError(`The version ${version} does not have four numbers.`);
  return { short: m[1], build: m[2] };
}

export function newerThan(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

const escapeXml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

type PlistValue = string | true | PlistValue[] | { [key: string]: PlistValue };

function plistValue(v: PlistValue, tab: string): string {
  if (v === true) return `${tab}<true/>\n`;
  if (typeof v === 'string') return `${tab}<string>${escapeXml(v)}</string>\n`;
  if (Array.isArray(v)) return `${tab}<array>\n${v.map((x) => plistValue(x, `${tab}\t`)).join('')}${tab}</array>\n`;
  return `${tab}<dict>\n${plistEntries(Object.entries(v), `${tab}\t`)}${tab}</dict>\n`;
}

const plistEntries = (entries: [string, PlistValue][], tab: string): string => entries.map(([k, v]) => `${tab}<key>${escapeXml(k)}</key>\n${plistValue(v, tab)}`).join('');

function plist(entries: [string, PlistValue][]): string {
  const body = plistEntries(entries, '\t');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${body}</dict>
</plist>
`;
}

// LSUIElement: the wallet program draws no window and no menu itself, so it gets no icon in the Dock.
// Without this line the Dock would show an icon that never answers.
// CFBundleURLTypes: a press on a link of the type lmeow: opens the wallet. macOS hands the link over as an Apple event,
// which a Node program cannot read, so the payment in the link does not arrive.
export function infoPlist(version: string): string {
  const v = macVersion(version);
  return plist([
    ['CFBundleDevelopmentRegion', 'en'],
    ['CFBundleDisplayName', APP_NAME],
    ['CFBundleExecutable', APP_NAME],
    ['CFBundleIconFile', ICON_NAME],
    ['CFBundleIdentifier', BUNDLE_ID],
    ['CFBundleInfoDictionaryVersion', '6.0'],
    ['CFBundleName', APP_NAME],
    ['CFBundlePackageType', 'APPL'],
    ['CFBundleShortVersionString', v.short],
    ['CFBundleURLTypes', [{ CFBundleTypeRole: 'Viewer', CFBundleURLName: 'LMEOW Wallet pay link', CFBundleURLSchemes: [LINK_SCHEME] }]],
    ['CFBundleVersion', v.build],
    ['LSApplicationCategoryType', 'public.app-category.finance'],
    ['LSMinimumSystemVersion', MIN_MACOS],
    ['LSUIElement', true],
  ]);
}

// What the hardened runtime has to allow, each with the reason. The list is as short as it can be.
// Left out on purpose: debugging by other programs, libraries of other makers, and DYLD_ variables.
export const ENTITLEMENTS: Record<string, string> = {
  'com.apple.security.cs.allow-jit': 'V8, the JavaScript engine in Node, writes machine code while it runs. Without this macOS stops it.',
};

export function entitlementsPlist(): string {
  return plist(Object.keys(ENTITLEMENTS).map((k) => [k, true]));
}

// The single dash signs without a name, which is what "ad hoc" means.
export function signArgs(app: string, entitlements: string): string[] {
  return ['--force', '--sign', '-', '--identifier', BUNDLE_ID, '--options', 'runtime', '--entitlements', entitlements, '--timestamp=none', app];
}

export const verifyArgs = (app: string): string[] => ['--verify', '--deep', '--strict', '--verbose=2', app];
export const unzipArgs = (zip: string, dir: string): string[] => ['-x', '-k', zip, dir];
