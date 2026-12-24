export type Bytes = Uint8Array;

// An everyday key alone: ML-DSA-65. The master key and the checkpoint keys are of this kind.
export interface KeyPair {
  publicKey: Bytes;
  secretKey: Bytes;
}

// A key that can own coins: the everyday key, the backup key (SLH-DSA-SHAKE-192s)
// and the address the two give together.
export interface WalletKey extends KeyPair {
  backupPublicKey: Bytes;
  backupSecretKey: Bytes;
  address: Bytes;
}

// Type 0: the first transfer from an address. It shows the everyday key and the hash of the backup key.
export interface TransferTx {
  version: 1;
  type: 0;
  nonce: number;
  fromPubKey: Bytes;
  fromBackupHash: Bytes;
  to: Bytes;
  amount: bigint;
  fee: bigint;
  memo: Bytes;
  signature: Bytes;
}

// Type 1: a release from the reserve in the everyday era.
export interface ReserveReleaseTx {
  version: 1;
  type: 1;
  nonce: number;
  fromPubKey: Bytes;
  fromBackupHash: Bytes;
  to: Bytes;
  amount: bigint;
  burnId: Bytes;
  burnTickets: bigint;
  signature: Bytes;
}

// Type 2: a transfer from an address whose public key the chain already stores.
export interface KnownKeyTransferTx {
  version: 1;
  type: 2;
  nonce: number;
  from: Bytes;
  to: Bytes;
  amount: bigint;
  fee: bigint;
  memo: Bytes;
  signature: Bytes;
}

// Type 3: a transfer in the backup era. It shows the hash of the everyday key and the backup key,
// and its signature is a backup signature.
export interface BackupTransferTx {
  version: 1;
  type: 3;
  nonce: number;
  fromKeyHash: Bytes;
  fromBackupPubKey: Bytes;
  to: Bytes;
  amount: bigint;
  fee: bigint;
  memo: Bytes;
  signature: Bytes;
}

// Type 4: a release from the reserve in the backup era.
export interface BackupReleaseTx {
  version: 1;
  type: 4;
  nonce: number;
  fromKeyHash: Bytes;
  fromBackupPubKey: Bytes;
  to: Bytes;
  amount: bigint;
  burnId: Bytes;
  burnTickets: bigint;
  signature: Bytes;
}

export type Tx = TransferTx | ReserveReleaseTx | KnownKeyTransferTx | BackupTransferTx | BackupReleaseTx;

export interface BlockHeader {
  version: number;
  height: number;
  prevId: Bytes;
  txRoot: Bytes;
  timestamp: number;
  difficulty: bigint;
  miner: Bytes;
  extra: Bytes;
  nonce: bigint;
}

export interface Block {
  header: BlockHeader;
  txs: Tx[];
  // The merged mining proof, exactly the bytes a pool hands in. Present only in a merge mined
  // block. It is not part of the block id.
  auxpow?: Bytes;
}

export interface Account {
  balance: bigint;
  nonce: number;
}

export interface Checkpoint {
  height: number;
  blockId: Bytes;
  keySerial: number;
  signature: Bytes;
}

export interface CheckpointKeyCert {
  serial: number;
  checkpointPubKey: Bytes;
  validFromHeight: number;
  signature: Bytes;
}

// Storage-agnostic view of the ledger before a block is applied.
export interface StateReader {
  getAccount(addressHash: Bytes): Account | undefined;
  hasBurn(burnId: Bytes): boolean;
  // The key registry: the public key stored for an address hash by its first applied type 0 transfer.
  getPubKey(addressHash: Bytes): Bytes | undefined;
}

// Everything a block changes. Keys are lowercase hex.
export interface StateDelta {
  accounts: Map<string, Account>;
  burns: string[];
  // Keys this block stored in the registry, address hash hex to public key. Undoing the block deletes exactly these.
  keys: Map<string, Bytes>;
  subsidy: bigint;
  fees: bigint;
  released: bigint;
}

// prevHeaders: the most recent headers before the one being checked, oldest first, at most 91.
export interface HeaderContext {
  prevHeaders: BlockHeader[];
  now: number;
}
