export const COIN = 100_000_000n;
export const PUBKEY_BYTES = 1952;
export const SIG_BYTES = 3309;
// The backup key is SLH-DSA-SHAKE-192s (FIPS 205). Its safety rests on a hash function only.
export const BACKUP_PUBKEY_BYTES = 48;
export const BACKUP_SECKEY_BYTES = 96;
export const BACKUP_SIG_BYTES = 16_224;
export const HASH_BYTES = 32;
export const BURN_ID_BYTES = 64;
export const HEADER_BYTES = 172;
// Merged mining (docs/design/MERGED_MINING.md). Limits on the proof a merge mined block carries.
// A real parent coinbase is 161 to 244 bytes and a real proof 539 to 836 (nine Dogecoin blocks).
// 20,000 bytes leave room for about 580 payout outputs. 22,100 is that plus both branches at
// their limit, the two indexes, the 32 byte field and the 80 byte parent header.
export const MAX_AUXPOW_BYTES = 22_100;
export const MAX_PARENT_COINBASE_BYTES = 20_000;
// Litecoin and every chain built on Bitcoin allow 2 to 100 bytes in a coinbase input script.
export const MAX_PARENT_COINBASE_SCRIPT_BYTES = 100;
export const MAX_AUX_BRANCH = 30;
// The guard on the difficulty rule, counted in target block times. Up to GRACE + STEP of silence
// nothing changes. Then the difficulty halves, and once more for every further STEP.
export const GUARD_GRACE_T = 10;
export const GUARD_STEP_T = 6;

export type NetworkName = 'main' | 'testnet' | 'regtest';

// A block id the program itself insists on at one height. idHex is 64 hex characters.
export interface FixedCheckpoint {
  height: number;
  idHex: string;
}

export interface Params {
  name: NetworkName;
  magic: string;
  addressPrefix: string;
  pow: 'scrypt' | 'sha3';
  targetBlockTime: number;
  genesisTimestamp: number;
  genesisDifficulty: bigint;
  minDifficulty: bigint;
  rpcPort: number;
  p2pPort: number;

  blockReward: bigint;
  halvingInterval: number;
  slowStartBlocks: number;
  premine: bigint;
  pawsPerTicketUnit: bigint;
  maxReleasesPerBlock: number;

  maxBlockBodyBytes: number;
  maxMemoBytes: number;
  // Policy, not consensus: the mempool, templates, wallet and pool ask for at least this many paws per transaction byte.
  minFeePerByte: bigint;

  difficultyWindow: number;
  medianTimeSpan: number;
  futureTimeLimit: number;

  maxReorgDepth: number;
  checkpointInterval: number;
  checkpointConfirmations: number;
  checkpointEndHeight: number;

  // The switch from the everyday key to the backup key. null: not set, every block is in the
  // everyday era. A number S: blocks at height S and above accept only backup signatures.
  // It is not set on any network at launch. Setting it is a rule change for every node.
  backupSwitchHeight: number | null;
  // Merged mining and the difficulty guard switch on together at this height. null: not set,
  // every block follows the rules of launch day. Setting it is a rule change for every node.
  auxSwitchHeight: number | null;
  // This chain's number in a pool's merged mining tree. The same on every network.
  auxChainId: number;
  // Blocks written into the program itself: at each listed height only the
  // block with this id is accepted. Heights rise strictly. No signature is
  // involved, so these hold whatever happens to a signature scheme. Empty on
  // every network today. A release that sets backupSwitchHeight fills it.
  fixedCheckpoints: readonly FixedCheckpoint[];

  // true: founder keys are derived from public test seeds (see genesis.ts). Never true on main.
  devKeys: boolean;
  // Set by the owner before a real launch. null means the network cannot start.
  // masterPubKeyHex: the master public key in hex. reserveAddress: the reserve's address as text.
  masterPubKeyHex: string | null;
  reserveAddress: string | null;
}

const shared = {
  blockReward: 9_999n * COIN,
  halvingInterval: 2_100_000,
  slowStartBlocks: 20_160,
  premine: 50_000_000_000n * COIN,
  // 2 tickets (6 decimals) for 1 LMEOW (8 decimals): 1e8 / (2 * 1e6)
  pawsPerTicketUnit: 50n,
  maxReleasesPerBlock: 50,
  maxBlockBodyBytes: 4_000_000,
  maxMemoBytes: 80,
  minFeePerByte: 1_000n,
  difficultyWindow: 90,
  medianTimeSpan: 11,
  maxReorgDepth: 10,
  checkpointInterval: 10,
  checkpointConfirmations: 2,
  checkpointEndHeight: 259_200,
  backupSwitchHeight: null,
  auxSwitchHeight: null,
  auxChainId: 77,
  fixedCheckpoints: [] as readonly FixedCheckpoint[],
} as const;

const main: Params = {
  ...shared,
  // The switch height of merged mining and the stall guard. Named by the owner on 2026-12-23
  // as the block nearest to 7:00 PM Eastern (00:00 UTC on 2026-12-24).
  auxSwitchHeight: 1380,
  name: 'main',
  magic: 'LMEOW-MAIN-1',
  addressPrefix: 'lmeow',
  pow: 'scrypt',
  targetBlockTime: 60,
  // Unix seconds, about a minute before the first miner starts. Never in the future.
  // Block 2 reads its block time from here. A late first block makes block 2 a third easier at most.
  genesisTimestamp: 1797987540,
  // Scrypt hashes expected per block. 72 billion is one 1.2 GH/s machine at one block a minute.
  // Agreed by the owner on 2026-12-22.
  genesisDifficulty: 72_000_000_000n,
  // The floor. The difficulty never goes below it.
  minDifficulty: 1_000_000n,
  rpcPort: 9332,
  p2pPort: 9333,
  futureTimeLimit: 180,
  devKeys: false,
  // Public half of the owner's master key file, made 2026-12-22. 3904 hex characters.
  masterPubKeyHex: '4346da360c413f596fa206f0b5977d4004d60d916ab2168c51c5165c432aea22d5c255aab34136c72482d41f6d554e9b6bc6d8a0912723bd9a7aa86fca3046c6c36a470a86eaed13fde5f76f71734ff6fd0c163b448e52558e9b7429c11e9e5ab9590e824b4a699bb696a9bfbbc6241a85402da2ddb469a60822b9c8d57d870daa845a6b732e80aba81d60c9565bd816a680b5404e44eeb52729cc5d4e008991dbbaead8790408d7a12c52f13b6b5df8fb47cdd98136f558dc66465dbdd89d1f4916021844b0efc2987b601b63b91122c862e5adb1ce51868e3075c721995629cb79f96ea4b79dfe8a5deb7671a78f6465f4f2571e6acb137439f4729416dae1bacdab797ecf8bccb40e4e89db1f7029d88b4ff202a5bc10e3c6f73c896c5f7e4eca11bfe697fe7d4e0b6511440fc4b056b24191c4cf8f443f7150ec6c2ecd356c6d79d04276cdf684be49aa5baea2dece31a09343249316f6311dd3dabf19e4c1957949085f6d0989d680d649408bf21d604b84453d5eeabdca108f4f9c5980b4711cdc8ba8bdf060f4bbaf707742c31692c0df6659932ebf5b085b782979445051f0d99fe559f4f5921579739179002596e6dedfbc6884c4afdfff1a0ef2fe27de39688c2f381850162031a949243c7d473a5b70722ac867a53ecce364746d920328bae39935ac4e3ebb521044583858cbb7623b164854fa99cde1b3f196c205099a818c486d290aadceb1c8d57ef7e19de83529686e9be956f12444fd0dde632221e92664b7d69f4928a25905f4cbe383a0a79c3f1bb983b845c23733cb323745322400e9c09d464f51538cf73fde2e3d75aaa9cb4b3dbf9c0b30507ac57a09b120b9d07c6a9e3bc50d6a2121e44fe390a8e17ea9ef4c9005ecc6d28f607f74fbd8efd2b9f57c7f3cde5e42c7e7120c09d4ae26fe7e559cc274a40dd251e0323777ff4bf2440d9d4da211e2d03196588a3396007a3a906d8edab18ea70766dae1b4c64e292005f96a46d7503452be1090ed6b5fdfef77df187abe0c037619ab9d4c47e11cd10a0aa83c7c8a8337e5a45c5ff824d799ad5b20ec91599e2bd5b5105cd43b8240b5330eb748a90b2ca47a207ca2d17f269d1e58f8f93f3f19e37d5f721823d554205e3162edc5411674c9b14893221b73d2f6e90bb4c3ce8a9bd14abb97b02f8f2c43e568566e1f9410e7fe1d16fe38c1ec899099db5501d1a267ecc48f7fe0f0802c7cf08aecd78e4a3d016a421ff7d63e23887646e67e512aaebe8fa274bb14f007e9375a371ed0c4d5f1cdeeae2b9b94b609b166a47c33b307430ddbb5fd0855ff345f07921c2a9add7963f95a0bbfdb32cdf1c7266b95c70a9cb7eabde63ccd81934fc506c8872c86820cb16042552e4b28fbab8b4abce408b9af0f12d6d514234ea35eafb6a0781139b6109c2c3b86a2a87fc3c7ade8728a3230008ed2020912454dd7b07c3fb04ae9da055dbe09d80e47936155398ff29dfe708ab48148de861576cb3fee510944981b975f876fa944dadec0afc7e728122dae685c3e5b9239d8fb1b4d439f326c1c635dd1d07c3c5e9a006208f45b41681a9cb5fe8996e91fb9d3098a942f0e5c1a6c15a72e28d2464074811d85944761cb50dc976907b8ffe8734d2d595d3b2a4588bbdb805df0fa27effe56c0b88eeb05a75d0ceb132f8a3af34f88ba6f01a3419840d0a893ed338b843b5041e7e2fd4bdb4a116d59044ffa2f41f97309910c7bb578bd155a150bd821fa6a27bc3b94701d035b7612be86e8133323ccc2b92adaf1b03e0997baa4df98c413242bf4ea4999ae829d3af66707ae9af82548e9cc57ff6b5b01044d75631c094b472dd4038c4af771d970a66f26aa2324072935bf97c922deb08f256a9a10e15a2bd39706afb12351b7ad55b6a3b9661a7ca82fc8d56146a65e1d27525a4c5e040c111cb74fa61f6327d86f1c734623ad68944dc9aae24d99dde736080dd9f130b596eaeb678a6c9f7ed3f877b668661b784fb33172aff30490d1a0fcfca47ef02ba652742c377496b6df0560409507380fa82beb642410cbc5a4aff34a38aace8eca1c78c23caaca1ffaaa02da4e165e5b88c3f53ab49ac0f3f82d197d065f17f8a4f0e5da891daa0c3d6da05c9e84c435ce5eac2c40e3b89c7cd737f2390d8110655f1369c0c771c71c5f2ffd3bf43fb44c5efa92c945e9b474f77cd68ecf5d888528b6ab54907918423c6a7b7de35899716fb2b9716165cd83f45c9f786e0101ffa1da555856700713eab6f33e063cabb0f0cd7845dd8289b8a0d26ecc1d8233955e499c25e8471c30e72fb2b62fd3f065a0764769529b873c518472ac19b6c580b6826a7a95414f74e5783482a0bbbb0602303433561ae2a39d15442d3a2bfc8e5bfd26ef758b8da12e212a0706edb7203aacda4f3e33e6505a0fef6a384b19d7078b15ffdf38b28700cfe9da999b97efcc0df932ad1a45a73f3575ed070c4c5dc5ebb576dc39fc6c6e911837401961ee3b6b4cc2e1768611ae4b599123101a615d554fe14a50af45ccd260fdf192a015b81660f2071878cc3659fdf33de504292c5024be2f0d3c48420628e3bb0abddde6ee09611e4ec6b123d5e3668745f67f880cd8da871ae8fca5f1cea9283a9adb1ac86840d7c9c2f2b9edfec5de24719dfbc746842eb5e1ee511ccf6a9b1e6369f17cedda48e333f8155b147020ea9d432081b3a074d75ce97d8faad8cde76c01890e8c54040578270b78fb8a3e32797d17',
  // Address of the owner's reserve key file, made 2026-12-22. It holds the premine.
  reserveAddress: 'lmeow1qpvf79udsgupjl0k9kwm05f0pmvtrae92szdsprdq4je8e8pcps5wcs5w3p',
};

const testnet: Params = {
  ...shared,
  name: 'testnet',
  magic: 'LMEOW-TEST-1',
  addressPrefix: 'tlmeow',
  pow: 'scrypt',
  targetBlockTime: 60,
  genesisTimestamp: 1_797_552_000,
  genesisDifficulty: 150_000n,
  minDifficulty: 15_000n,
  rpcPort: 19332,
  p2pPort: 19333,
  futureTimeLimit: 180,
  devKeys: true,
  masterPubKeyHex: null,
  reserveAddress: null,
};

const regtest: Params = {
  ...shared,
  name: 'regtest',
  magic: 'LMEOW-REG-1',
  addressPrefix: 'rlmeow',
  pow: 'sha3',
  targetBlockTime: 2,
  genesisTimestamp: 1_797_552_000,
  genesisDifficulty: 20_000n,
  minDifficulty: 1_000n,
  rpcPort: 29332,
  p2pPort: 29333,
  futureTimeLimit: 6,
  devKeys: true,
  masterPubKeyHex: null,
  reserveAddress: null,
};

const all: Record<NetworkName, Params> = { main, testnet, regtest };

export function minFee(params: Params, txBytes: number): bigint {
  if (!Number.isSafeInteger(txBytes) || txBytes < 0) throw new Error(`bad transaction size: ${txBytes}`);
  return params.minFeePerByte * BigInt(txBytes);
}

// True when a block at this height accepts only backup signatures.
// The height of the last fixed checkpoint, or 0 when there is none.
export function lastFixedCheckpointHeight(params: Params): number {
  const f = params.fixedCheckpoints;
  return f.length === 0 ? 0 : f[f.length - 1].height;
}

export function backupEraAt(params: Params, height: number): boolean {
  return params.backupSwitchHeight !== null && height >= params.backupSwitchHeight;
}

// A switch height is null or a whole number of at least 1. Height 0 is the genesis block, which
// is version 1 on every network. A wrong value is a setup fault, so the error is a plain Error.
// checkVersion runs this for every header. auxEraAt does not, because the guard's tests use 0.
export function checkAuxSwitchHeight(params: Params): void {
  const s = params.auxSwitchHeight;
  if (s === null) return;
  if (!Number.isSafeInteger(s) || s < 1) throw new Error(`auxSwitchHeight must be null or a whole number of at least 1, got ${s}`);
}

// True when a block at this height follows the merged mining rules and the difficulty guard.
export function auxEraAt(params: Params, height: number): boolean {
  return params.auxSwitchHeight !== null && height >= params.auxSwitchHeight;
}

export function getParams(name: NetworkName): Params {
  const p = all[name];
  if (!p) throw new Error(`unknown network: ${name}`);
  return p;
}
