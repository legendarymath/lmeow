# How LMEOW works

The rules of the chain in plain words, with the exact numbers. The code in [`src/core`](../src/core) is the final word. Most numbers here are settings in [`src/core/params.ts`](../src/core/params.ts). They are the main network's values.

## Keys and addresses

Every address is tied to two keys, and both come from the same 24 words.

| Key | Scheme | Public key | Signature | When it signs |
|---|---|---|---|---|
| Everyday key | ML-DSA-65, FIPS 204 | 1,952 bytes | 3,309 bytes | Every transfer today |
| Backup key | SLH-DSA-SHAKE-192s, FIPS 205 | 48 bytes | 16,224 bytes | Only after the switch |

- The everyday key is a lattice signature. It is fast and small enough for daily use.
- The backup key rests on a hash function and nothing else. It is large and slow, so it waits in reserve.
- An address is a hash of both keys, written in bech32m. On the main network it starts with `lmeow1`.
- **The switch.** If lattice signatures are ever broken, a software release sets a block height. From that height on, only backup signatures move coins. No holder has to do anything before that day, because the backup key was fixed when the address was made. The switch is not set on any network today.

Where the randomness for a new wallet comes from is in [`src/core/entropy.ts`](../src/core/entropy.ts). It mixes several draws from the operating system. If one of them is missing or repeats, the wallet refuses to make a key.

## Transfers

LMEOW keeps accounts, like a bank ledger. Each address has a balance and a counter. A transfer names the counter it expects, so the same transfer can never be applied twice.

| Kind | Size | What it is |
|---|---|---|
| First transfer | 5,355 bytes | The first send from an address. It carries the full everyday public key, and the chain remembers it. |
| Repeat transfer | 3,403 bytes | Every send after that. The key is already known, so it is left out. |
| Backup transfer | 16,366 bytes | A send signed with the backup key. Valid only after the switch. |
| Release | 5,415 bytes | Moves coins out of the reserve. Only the reserve address can send it. |

- Every signature covers the network's name and the id of its first block. A signature made for one network is worth nothing on another.
- A transfer can carry a memo of up to 80 bytes. The sizes above are without a memo. A memo adds its own bytes.
- The lowest fee is 1,000 paws for each byte. Without a memo that is 0.05355 LMEOW for a first transfer and 0.03403 LMEOW for a repeat transfer. Fees go to the miner of the block.

## Blocks and mining

- A block is found about once a minute.
- The puzzle is Scrypt with N 1024, r 1 and p 1. Those are Dogecoin's and Litecoin's settings, and the 80 byte work header has the layout their mining machines expect. So the same machines and the same pool software work here.
- Since block 1380 a block can also be merge mined. The work is then done on a block of another Scrypt chain, such as Litecoin, and the LMEOW block carries a proof of it in Dogecoin's format. LMEOW's chain id is 77. Mining LMEOW alone stays valid. [Mine LMEOW](MINING.md#merged-mining) has the facts for pools.
- A block may hold up to 4,000,000 bytes of transfers. A node fills its own blocks to 1,000,000 bytes unless its operator raises that.
- There is no special reward transfer. The block names the miner's address, and the reward and the fees are credited to it when the block is applied.
- The best chain is the one with the most work, within the limits in the section on rewriting below.

The tests in [`src/core/pow.test.ts`](../src/core/pow.test.ts) run real Dogecoin and Litecoin block headers through the same function, so you can check that the puzzle is the real one.

## Difficulty

The difficulty changes after every block. The rule is Dogecoin's, known as DigiShield.

1. Take the time the last block needed.
2. Move one eighth of the way from 60 seconds toward that time.
3. Keep the result between 45 and 90 seconds.
4. Scale the difficulty by 60 divided by that result.

One slow block can lower the next difficulty by a third at most. One fast block can raise it by about 13% at most. A block time between 53 and 67 seconds changes nothing.

This rule has one difference from Dogecoin's, and it is on purpose. Dogecoin measures the last block against the block before it. LMEOW measures it against the highest timestamp in the last 90 blocks. With honest clocks both give the same number. The difference only shows when a miner stamps one block ahead and the next one back to pull the difficulty down. That trick does not work here.

**The stall guard.** Since block 1380 the difficulty also falls while the chain waits for a block. It halves once a new block's timestamp is 16 minutes past that same highest timestamp, and it halves again for every 6 minutes after that. The next blocks start from the lower difficulty and climb by the rule above.

On the main network the difficulty never goes below 1,000,000.

## Money

- **Block reward:** 9,999 LMEOW.
- **Slow start:** at block `h` from 1 to 20,159 the reward is `9,999 × (h + 1) / 20,160`, rounded down to a whole paw. It reaches the full amount at block 20,159, about 14 days in. Block 0 pays no reward.
- **Halving:** the reward halves every 2,100,000 blocks, about every 4 years.
- **Reserve:** 50,000,000,000 LMEOW are made in block 0 and sit in the reserve address. Nothing else is made before mining.
- **Limit:** the reserve plus everything mining can ever pay is 91,895,015,078.58393146 LMEOW. The function `maxSupply` in [`src/core/reward.ts`](../src/core/reward.ts) gives the exact number.
- One LMEOW is 100,000,000 paws.

## Protection against rewriting

A young chain has little mining power behind it, so an attacker could try to rent more and rewrite history. LMEOW has three guards.

**1. The rewrite limit.** A node refuses to undo more than 10 blocks of its best chain, unless the new branch has at least twice the work of the blocks it replaces. A shallow race is won by the most work, as on any chain. A deep rewrite needs about two thirds of all mining power, where other chains fall at one half. Since block 1380 the limit holds only when the replaced blocks also carry more than 8.75 times the work of the hardest recent block. At a steady difficulty 11 blocks always do. After a stall or a fast climb it can take more blocks.

**2. Signed checkpoints, for the first 259,200 blocks.** That is about 180 days. Every 10 blocks, once 2 more blocks are on top, the checkpoint signer signs the block. Nodes never move to a chain that leaves a signed block out.

What the checkpoint key can do: pin history. What it cannot do: make coins, spend anyone's coins, change a rule, or make a node break the rewrite limit.

What a thief with that key could do: with mining power of their own, pick which of two competing histories wins among the blocks the rewrite limit does not cover yet. Without mining power, stall the chain by signing a block that does not exist. Both end when the key is replaced, which needs a master key that is kept offline. Its public half is in `params.ts`.

After block 259,200 no signed checkpoint counts. The chain then stands on mining and the rewrite limit alone.

**3. The alarm.** A node raises an alarm when it sees something that should never happen. Two signed checkpoints for the same height. A checkpoint that fights with history the node will not undo. A checkpoint that names a block the node found invalid. From then on the node refuses every rewrite that reaches below the disputed height, until a person has looked.

## Networks

| Network | For | Addresses | Peer port | Web port |
|---|---|---|---|---|
| `main` | The real coin | `lmeow1` | 9333 | 9332 |
| `testnet` | Play coins with the real puzzle | `tlmeow1` | 19333 | 19332 |
| `regtest` | Play coins on one computer, a block every 2 seconds | `rlmeow1` | 29333 | 29332 |

The main network's first block is `2ea72e48792e1389539f88cc6e7eb2708ed12c548847692d7a0d04cc71ed227e`. A node tells you its first block at `/status`, and the wallet will not sign a send for a node that reports another one.
