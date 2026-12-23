import { readFileSync } from 'node:fs';
import { founderKeys, fromHex, parseCert, serializeCert, toHex, verifyCert } from '../core/index.ts';
import type { CheckpointKeyCert, Params } from '../core/index.ts';

const FORMAT = 'lmeow-checkpoint-cert';

export function certFileText(params: Params, cert: CheckpointKeyCert): string {
  const body = {
    format: FORMAT,
    version: 1,
    network: params.name,
    serial: cert.serial,
    validFromHeight: cert.validFromHeight,
    checkpointPubKey: toHex(cert.checkpointPubKey),
    certHex: toHex(serializeCert(cert)),
  };
  return JSON.stringify(body, null, 2) + '\n';
}

// The readable fields are a convenience. certHex is what counts, and the two
// must agree or the file is refused.
export function readCertFile(path: string): { network: string; cert: CheckpointKeyCert } {
  let f: Record<string, unknown>;
  try {
    f = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(`${path} is not a certificate file (invalid JSON)`);
  }
  if (f.format !== FORMAT || f.version !== 1 || typeof f.certHex !== 'string') throw new Error(`${path} is not a LMEOW checkpoint certificate`);
  const cert = parseCert(fromHex(f.certHex));
  if (cert.serial !== f.serial || cert.validFromHeight !== f.validFromHeight || toHex(cert.checkpointPubKey) !== f.checkpointPubKey) {
    throw new Error(`${path}: the readable fields do not match certHex`);
  }
  return { network: String(f.network), cert };
}

export function checkCertForNetwork(params: Params, network: string, cert: CheckpointKeyCert): string | null {
  if (network !== params.name) return `certificate is for network ${network}, not ${params.name}`;
  if (!verifyCert(params, cert, founderKeys(params).masterPubKey)) return `certificate signature does not verify against the ${params.name} master key`;
  return null;
}
