// Whose journal the data folder holds. The bridge signs above what its journal explains, so a
// journal of another key, or an empty one beside a key that has already spent, makes it promise
// payments that can never be made, or forget some it promised. This is asked once at every start,
// before anything else is read from the journal.
import type { Params } from '../core/index.ts';
import { ConsensusError, decodeAddress, encodeAddress, fromHex, genesisId, parseTx, toHex, txSender } from '../core/index.ts';
import type { NodeAccount, NodeClient, NodeStatus } from './node.ts';
import type { Records } from './records.ts';

export interface ClaimOptions {
  params: Params;
  // The payout address of the key file.
  address: string;
  records: Records;
  node: NodeClient;
  // The answer of the node's GET /status, already checked to be this chain's.
  status: NodeStatus;
  // The operator's word, for this one address, that no other journal of the key holds a payment
  // still owed (--new-journal). Absent: none was given.
  newJournal?: string;
  nowS: number;
  log: (line: string) => void;
}

export async function claimJournal(o: ClaimOptions): Promise<void> {
  const { records, address, params } = o;
  const genesis = toHex(genesisId(params));
  const refuse: (why: string) => never = (why) => {
    o.log(`WRONG JOURNAL: ${why} Nothing was started.`);
    throw new Error(`${why} Nothing was started.`);
  };
  const accepted = o.newJournal === address;
  if (o.newJournal !== undefined && !accepted) refuse(`--new-journal names ${o.newJournal}, and the key file holds ${address}.`);

  let id = records.identity();
  if (id === undefined && !records.empty()) {
    // A journal from before the identity was kept. Its own transfers name their key.
    const signer = signerOf(records, params);
    if (signer !== null) id = { address: signer, network: params.name, genesis, first_nonce: 0, created: o.nowS };
  }
  if (id !== undefined) {
    if (id.address !== address) {
      refuse(`The journal in the data folder belongs to the key ${id.address}, and the key file holds ${address}. If the key file was changed by mistake, put the old one back. For a new key set dataDir to a new folder, and keep the old folder: it holds what the old key still owes.`);
    }
    if (id.network !== params.name || id.genesis !== genesis) {
      refuse(`The journal in the data folder was written on network ${id.network} with genesis ${id.genesis}, and the settings say ${params.name} with genesis ${genesis}. Set dataDir to a folder of its own for each network.`);
    }
  }

  const acct = await o.node.account(address);
  const explained = id === undefined ? 0 : Math.max(records.explainedNonce(), id.first_nonce);
  if (id === undefined) {
    // A new journal, or an old one that holds solved blocks and no transfer.
    if (!accepted) {
      if (o.status.syncing !== false) {
        refuse('The data folder has no journal of this key yet, and the node is still syncing, so it cannot say whether the key was used before. Start the bridge again once the node is synced.');
      }
      const seen = used(acct, records.empty());
      if (seen !== null) {
        refuse(`The data folder has no journal of the key ${address}, and the chain knows that key already: ${seen}. If a bridge ran with this key before, set dataDir back to its folder: its journal may hold payments that the pool counts as paid and that were never sent. If that folder is lost, stop the pool's payouts and follow "If the data folder is lost" in the README before anything else. If no bridge ever ran with this key, start once with --new-journal ${address}, then without it.`);
      }
    }
    // With the operator's word, a transfer that still waits in the node is settled too.
    const from = Math.max(acct.nonce, acct.pendingNonce);
    records.setIdentity({ address, network: params.name, genesis, first_nonce: from, created: o.nowS });
    o.log(`a new journal for the key ${address} on ${params.name}, from nonce ${from}`);
    return;
  }
  // An older copy of the journal, or another program that spent from the key: the chain applied
  // more transfers of the key than the journal ever signed. A node that is behind shows fewer,
  // never more, and the payment calls ask the same again.
  if (acct.nonce > explained) {
    if (!accepted) {
      refuse(`The chain has applied transfers of the key ${address} up to nonce ${acct.nonce - 1}, and the journal in the data folder knows none from nonce ${explained} on. It is an older copy, or another program spent from this key. Put the newest journal back: it may hold payments that the pool counts as paid and that were never sent. If there is none, or everything in it is settled, start once with --new-journal ${address}, then without it.`);
    }
    id = { ...id, first_nonce: Math.max(acct.nonce, acct.pendingNonce) };
    o.log(`the journal of the key ${address} goes on from nonce ${id.first_nonce} on the operator's word`);
  } else if (accepted) {
    // Left in a start command, the word would wave through the next wrong journal unseen.
    refuse('The journal in the data folder fits the key and the chain, so --new-journal is not needed. Take it out of the start command.');
  }
  const kept = records.identity();
  if (kept === undefined || kept.first_nonce !== id.first_nonce) records.setIdentity(id);
}

// What the chain knows of a key that should be new, or null. Block rewards are no use of a key
// when the journal itself holds solved blocks.
function used(a: NodeAccount, empty: boolean): string | null {
  if (a.nonce > 0) return `it has made ${a.nonce} transfers`;
  if (a.pendingNonce > 0) return 'a transfer of it waits in the node';
  if (empty && BigInt(a.balance) > 0n) return 'it holds coins';
  return null;
}

// The address that signed the transfers of a journal, or null when it holds none that can be read.
function signerOf(records: Records, params: Params): string | null {
  const first = records.firstPayment();
  if (first === undefined) return null;
  try {
    // A recipient of another network does not decode here.
    decodeAddress(params, first.address);
    return encodeAddress(params, txSender(parseTx(fromHex(first.hex))));
  } catch (e) {
    if (e instanceof ConsensusError) throw new Error(`The first transfer of the journal is not one of network ${params.name}, or cannot be read. Check dataDir and network in the settings. Nothing was started.`);
    throw e;
  }
}
