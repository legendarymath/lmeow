# Mine LMEOW

LMEOW is mined with Scrypt, the same puzzle as Dogecoin and Litecoin. Any Scrypt mining machine works.

## The fast way: the public pool

You need a Scrypt machine, one you own or one you rent, and an LMEOW address. [The wallet](WALLET.md) makes the address.

| Setting | Value |
|---|---|
| Pool address | `stratum+tcp://pool.lmeow.org:9340` |
| Username | Your own LMEOW address. With several machines add a dot and a name, like `lmeow1...yours.rig1`. |
| Password | `x`. The pool does not check it. |

There is no account and no sign up. Open [lmeow.org/pool](https://lmeow.org/pool), paste your address, and your machine shows up within a few minutes.

How the pool pays:

- The pool keeps 1% of each block it finds.
- The rest is split by work. The pool counts back over the newest shares before the block until their work adds up to 2 times the work of that block, and pays each share for the work in it. Miners call this PPLNS.
- A block pays out once it is 20 blocks deep, about 20 minutes.
- When your unpaid balance reaches 10 LMEOW, the pool sends it to your address by itself, minus the network fee.

## Mining on a plain computer

A processor is many thousands of times slower than a mining machine and will earn close to nothing. It is good for a test and for learning how it works.

This repository has a small miner for that:

```
node src/miner/main.ts --network main --pool pool.lmeow.org:9340 --address <your address> --threads 2
```

## Run your own pool

The pool program in [`src/pool`](../src/pool) is the same one the public pool runs. It needs a node of your own, see [Run a node](RUN_A_NODE.md).

1. Make the pool's wallet. It is a hot wallet that pays your miners, so keep only what it needs in it.

   ```
   node src/wallet/main.ts new --network main --wallet pool-key.json
   ```

2. Write `pool.json`:

   ```json
   {
     "network": "main",
     "nodeUrl": "http://127.0.0.1:9332",
     "keyFile": "pool-key.json",
     "bindHost": "0.0.0.0",
     "feePercent": 1
   }
   ```

3. Start it. It asks for the wallet's password once, with hidden input, and keeps only the key in memory.

   ```
   node src/pool/main.ts --config pool.json
   ```

Miners connect to port 9340. The status page is on port 9341. `node src/pool/main.ts --help` lists every field, with share difficulty, the payout threshold and the connection limit for each internet address.

The node behind a pool must keep every block, so do not prune it. Before you replace a pool that already runs, read the pool's guide, [`src/pool/README.md`](../src/pool/README.md). It says how to check the new program against your live records first, and what each line that starts with MUST ACT asks of you.

Mining alone works the same way. Run your own node and your own pool, and point your machine at it.

## Merged mining

Since block 1380 a pool can mine LMEOW together with Litecoin or another Scrypt coin, with the same work. The proof has Dogecoin's format. The public pool mines LMEOW alone for now. The program that connects a merged mining pool to an LMEOW node is the pool bridge in [`src/auxrpc`](../src/auxrpc). It answers the calls a pool already makes to Dogecoin, and it pays your miners from its own key. It is new. It is tested, and no outside pool has run it yet, so start with a small balance on its key. Read [its guide](../src/auxrpc/README.md) first.

If you run your own pool or miner software, these are the facts:

| | |
|---|---|
| Chain id | 77 |
| Version of a block mined alone | `0x004D0001` |
| Version of a merge mined block | `0x004D0101` |
| Largest proof | 22,100 bytes |

- Mining LMEOW alone stays valid. Nobody has to merge mine.
- A node refuses version 1 from block 1380 on. Take the version from the node's template. The pool and the miner in this repository do that.
- A merge mined block goes to `POST /mining/submit` with its proof as hex in the field `auxpowHex`. Its header has nonce 0.
- The exact checks are in [`src/core/auxpow.ts`](../src/core/auxpow.ts). They are stricter than Dogecoin's in a few places. The mark `fabe6d6d` must stand in front of the root, and the parent's coinbase must be in the form without witness data.

## The numbers a miner cares about

| | |
|---|---|
| Block time | 1 minute |
| Full block reward | 9,999 LMEOW |
| Slow start | The reward grows in even steps over the first 20,160 blocks, about 14 days |
| Halving | Every 2,100,000 blocks, about 4 years |
| Difficulty | Adjusts after every block. It also falls when no block comes for 16 minutes. |
| Block size | Up to 4 MB |

The slow start means nobody gets a pile of full rewards for being first.
