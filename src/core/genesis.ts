import type { Block, Bytes, KeyPair, StateDelta, WalletKey } from './types.ts';
import type { Params } from './params.ts';
import { HASH_BYTES, PUBKEY_BYTES } from './params.ts';
import { Writer, fromHex, toHex, utf8 } from './bytes.ts';
import { tagged } from './hash.ts';
import { keyFromSeed, walletKeyFromSeed } from './keys.ts';
import { decodeAddress, everydayKeyHash } from './address.ts';
import { blockId } from './header.ts';

// The reserve owns coins, so it has both keys. The master key and the
// checkpoint key only sign checkpoints, so each is an everyday key alone.
interface DevKeys {
  master: KeyPair;
  reserve: WalletKey;
  checkpoint: KeyPair;
}

interface FounderKeys {
  masterPubKey: Bytes;
  reserveAddress: Bytes;
}

// The dev keys depend on the network name only, and the reserve's backup key
// takes half a second to make, so they are kept per name.
const devCache = new Map<string, DevKeys>();
const founderCache = new WeakMap<Params, FounderKeys>();
const genesisIdCache = new WeakMap<Params, Bytes>();

export function devSecretKeys(params: Params): DevKeys {
  if (!params.devKeys) {
    throw new Error(`network ${params.name} has no dev keys. Its founder keys must be generated offline by the owner.`);
  }
  let keys = devCache.get(params.magic);
  if (!keys) {
    const seed = (role: string) => tagged('LMEOW-DEV-' + role, utf8(params.magic));
    keys = { master: keyFromSeed(seed('master')), reserve: walletKeyFromSeed(seed('reserve')), checkpoint: keyFromSeed(seed('checkpoint')) };
    devCache.set(params.magic, keys);
  }
  return keys;
}

export function founderKeys(params: Params): FounderKeys {
  let keys = founderCache.get(params);
  if (keys) return keys;
  let masterPubKey: Bytes;
  let reserveAddress: Bytes;
  if (params.devKeys) {
    const dev = devSecretKeys(params);
    masterPubKey = dev.master.publicKey;
    reserveAddress = dev.reserve.address;
  } else {
    if (params.masterPubKeyHex === null || params.reserveAddress === null) {
      throw new Error(`founder keys for network ${params.name} are not set. The node cannot start until the owner adds them to params.ts.`);
    }
    masterPubKey = fromHex(params.masterPubKeyHex);
    if (masterPubKey.length !== PUBKEY_BYTES) {
      throw new Error(`masterPubKeyHex for network ${params.name} must be ${PUBKEY_BYTES} bytes of hex.`);
    }
    reserveAddress = decodeAddress(params, params.reserveAddress);
  }
  keys = { masterPubKey, reserveAddress };
  founderCache.set(params, keys);
  return keys;
}

// The first block names the network, the reserve's address, the master key and
// the premine. A chain that differs in any of them has another first block.
export function genesisBlock(params: Params): Block {
  const { masterPubKey, reserveAddress } = founderKeys(params);
  return {
    header: {
      version: 1,
      height: 0,
      prevId: new Uint8Array(HASH_BYTES),
      txRoot: new Uint8Array(HASH_BYTES),
      timestamp: params.genesisTimestamp,
      difficulty: params.genesisDifficulty,
      miner: new Uint8Array(HASH_BYTES),
      extra: tagged(
        'LMEOW-GENESIS',
        utf8(params.magic),
        reserveAddress,
        everydayKeyHash(masterPubKey),
        new Writer().u64(params.premine).finish(),
      ),
      nonce: 0n,
    },
    txs: [],
  };
}

// The id of the first block. Every signed transaction names it, so a transfer
// signed for one chain is worth nothing on any other.
export function genesisId(params: Params): Bytes {
  let id = genesisIdCache.get(params);
  if (!id) {
    id = blockId(genesisBlock(params).header);
    genesisIdCache.set(params, id);
  }
  return id;
}

export function genesisState(params: Params): StateDelta {
  const reserve = toHex(founderKeys(params).reserveAddress);
  return {
    accounts: new Map([[reserve, { balance: params.premine, nonce: 0 }]]),
    burns: [],
    keys: new Map(),
    subsidy: 0n,
    fees: 0n,
    released: 0n,
  };
}
