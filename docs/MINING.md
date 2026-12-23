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
- The rest is split over the last 10,000 shares, weighted by the work in each share. Miners call this PPLNS.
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

Mining alone works the same way. Run your own node and your own pool, and point your machine at it.

## The numbers a miner cares about

| | |
|---|---|
| Block time | 1 minute |
| Full block reward | 9,999 LMEOW |
| Slow start | The reward grows in even steps over the first 20,160 blocks, about 14 days |
| Halving | Every 2,100,000 blocks, about 4 years |
| Difficulty | Adjusts after every block |
| Block size | Up to 4 MB |

The slow start means nobody gets a pile of full rewards for being first.
