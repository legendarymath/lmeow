// The two signature checks with Node's built in OpenSSL. This is a second
// implementation next to the noble library the node itself uses. Pure mode,
// empty context: what node:crypto does for these schemes with a null digest.
import { createPublicKey, verify as osslVerify } from 'node:crypto';
import type { Bytes } from '../core/index.ts';

const MLDSA_KEY = 1952;
const MLDSA_SIG = 3309;
const SLH_KEY = 48;
const SLH_SIG = 16224;

function check(alg: string, key: Bytes, message: Bytes, signature: Bytes): boolean {
  try {
    const pub = createPublicKey({ key: { kty: 'AKP', alg, pub: Buffer.from(key).toString('base64url') } as never, format: 'jwk' });
    return osslVerify(null, message, pub, signature);
  } catch {
    return false;
  }
}

export function osslVerifyMlDsa65(key: Bytes, message: Bytes, signature: Bytes): boolean {
  if (key.length !== MLDSA_KEY || signature.length !== MLDSA_SIG) return false;
  return check('ML-DSA-65', key, message, signature);
}

export function osslVerifySlhDsaShake192s(key: Bytes, message: Bytes, signature: Bytes): boolean {
  if (key.length !== SLH_KEY || signature.length !== SLH_SIG) return false;
  return check('SLH-DSA-SHAKE-192s', key, message, signature);
}

// scheme 0 ML-DSA-65, 1 SLH-DSA-SHAKE-192s, as in a PREPARE entry. No key gives false.
export function osslVerifyEntry(scheme: number, key: Bytes | null, message: Bytes, signature: Bytes): boolean {
  if (!key) return false;
  if (scheme === 0) return osslVerifyMlDsa65(key, message, signature);
  if (scheme === 1) return osslVerifySlhDsaShake192s(key, message, signature);
  return false;
}
