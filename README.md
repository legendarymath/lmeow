<p align="center">
  <a href="https://lmeow.org"><img src="docs/lmeow.jpg" alt="LMEOW, the quantum-resistant memecoin" width="820"></a>
</p>

<h1 align="center">LMEOW</h1>

<p align="center"><b>The first quantum-resistant memecoin.</b><br>
Its own chain. Mined like Dogecoin. Signed for the age of quantum computers.</p>

<p align="center">
  <a href="https://lmeow.org">Site</a> ·
  <a href="https://explorer.lmeow.org/explorer">Explorer</a> ·
  <a href="https://lmeow.org/docs/wallet">Wallet</a> ·
  <a href="https://lmeow.org/pool">Pool</a> ·
  <a href="https://lmeow.org/docs">Docs</a> ·
  <a href="https://t.me/join_lmeow">Telegram</a>
</p>

---

## Why LMEOW

Bitcoin, Dogecoin, Ethereum and Solana sign every payment with elliptic curve math. A large enough quantum computer breaks that math. Nobody knows the year it arrives. LMEOW does not wait for it.

- **Two quantum-resistant keys behind every address.** The everyday key is ML-DSA-65, the lattice signature the United States standardized as FIPS 204. The backup key is SLH-DSA, FIPS 205, which rests on a hash function alone. If lattice math ever falls, a software release switches the network to the backup key, and nobody has to move a coin first.
- **Mined with Scrypt.** The same puzzle as Dogecoin and Litecoin, with the same settings. The machines that mine those coins mine LMEOW.
- **A real cap.** Dogecoin pays 10,000 coins a block forever. LMEOW pays 9,999, because a cat has nine lives, and the reward halves every 2,100,000 blocks. Fewer than 91.9 billion LMEOW can ever exist.
- **No head start for the first miner.** The reward starts near zero and climbs in even steps to the full 9,999 over the first 20,160 blocks, about 14 days.
- **Hard to rewrite while it is small.** At a steady difficulty a node refuses to undo more than 10 blocks unless the attacker shows twice the work. For the first 180 days, signed checkpoints also pin history every 10 blocks.

## The numbers

| | |
|---|---|
| Ticker | LMEOW |
| Block time | 1 minute |
| Mining puzzle | Scrypt, N 1024, r 1, p 1 |
| Block reward | 9,999 LMEOW, halves every 2,100,000 blocks (about 4 years) |
| Slow start | Reward grows in even steps over the first 20,160 blocks |
| Most that can ever exist | 91,895,015,078.58393146 LMEOW |
| Reserve | 50,000,000,000 LMEOW made in block 0, counted inside that limit |
| Difficulty | Adjusts after every block. Dogecoin's rule, with one hardening and a stall guard |
| Signatures | ML-DSA-65 every day, SLH-DSA-SHAKE-192s as backup |
| Block size limit | 4 MB |
| Smallest piece | 0.00000001 LMEOW, called a paw |
| Lowest fee | 0.00001 LMEOW for each byte of a transfer |
| Addresses start with | `lmeow1` |
| Peer port | 9333 |
| First block | `2ea72e48792e1389539f88cc6e7eb2708ed12c548847692d7a0d04cc71ed227e` |

## What is in this repository

Everything that runs the network. The programs are TypeScript that Node.js runs directly. There is no build step.

| Folder | What it is |
|---|---|
| [`src/core`](src/core) | The rules. Blocks, transfers, keys, addresses, rewards, difficulty, checkpoints. |
| [`src/node`](src/node) | The full node. It checks every block itself, talks to other nodes and answers web requests. |
| [`src/wallet`](src/wallet) | The wallet. Command line, a local wallet page, and the Windows desktop app. |
| [`src/miner`](src/miner) | A small processor miner for tests. Real mining uses Scrypt machines through a pool. |
| [`src/pool`](src/pool) | A Stratum mining pool with shares, payouts and a status page. Read its guide before you replace a running pool. |
| [`src/auxrpc`](src/auxrpc) | The pool bridge. A pool that merge mines Dogecoin uses it to add LMEOW and to pay its miners. New: read its guide first. |
| [`src/monitor`](src/monitor) | The block explorer and a monitor that raises alerts. |
| [`src/signer`](src/signer) | The checkpoint signer that pins history during the first 180 days. |
| [`src/checker`](src/checker) | The plug for an optional second block checker that runs beside a node. |
| [`src/skin`](src/skin) | The shared look of the wallet, explorer and pool pages. |
| [`scripts/pack`](scripts/pack) | Builds the Windows wallet you can download from the site. |
| [`scripts/localnet`](scripts/localnet) | Starts a whole test network on your own computer. |

## Quick start

You need [Node.js](https://nodejs.org) 24 or newer.

```
git clone https://github.com/legendarymath/lmeow.git
cd lmeow
npm ci
```

**See a whole network run on your computer.** Three nodes, a checkpoint signer, two miners, a pool and an explorer, all local, with play coins:

```
npm run localnet
```

**Run a real node.** It holds no coins and no key. It checks the chain and passes it on:

```
node src/node/main.ts --network main --connect seed1.lmeow.org:9333,seed2.lmeow.org:9333
```

**Open the wallet.** On Windows, [download the app](https://lmeow.org/docs/wallet). From source on any system:

```
node src/wallet/main.ts new --network main --wallet my-wallet.json
node src/wallet/main.ts ui  --network main --wallet my-wallet.json --node https://node.lmeow.org
```

**Mine.** Point any Scrypt machine at the pool. Your LMEOW address is the username. There is no account and no sign up:

```
stratum+tcp://pool.lmeow.org:9340
```

## Guides

- [How LMEOW works](docs/HOW_IT_WORKS.md). The rules in plain words, with the exact numbers.
- [Run a node](docs/RUN_A_NODE.md). Start one, open it to the network, read the chain from your own programs.
- [Mine LMEOW](docs/MINING.md). Use the public pool, or run your own pool.
- [The wallet](docs/WALLET.md). Make one, keep it safe, build the Windows app yourself.

## Check it yourself

```
npm run typecheck
npm test
```

The tests include real Dogecoin and Litecoin block headers, so you can see that the Scrypt puzzle here is the real one.

## Where it stands

Plain facts, so nobody has to guess.

- **The rules changed at block 1380.** Merged mining and a stall guard switched on there. A node from before the change stops at block 1379. [Run a node](docs/RUN_A_NODE.md#update-a-node-from-before-block-1380) says how to update it.
- **It is new.** The main network's first block is stamped 2026-12-23, 00:59 UTC. LMEOW has not had an outside security audit. The code is here so that you can read it and break it.
- **Checkpoints are signed by the LMEOW team for the first 259,200 blocks**, about 180 days. The checkpoint key pins history. It cannot make coins, spend anyone's coins or change a rule, and it cannot make a node break the rewrite limit. After block 259,200 no signed checkpoint counts. [How LMEOW works](docs/HOW_IT_WORKS.md) says what a thief with that key could and could not do.
- **The reserve is one address anyone can watch.** The 50,000,000,000 LMEOW from block 0 sit in `lmeow1qpvf79udsgupjl0k9kwm05f0pmvtrae92szdsprdq4je8e8pcps5wcs5w3p`. Coins leave it only through release transfers, and every release is on the chain for anyone to see. The site explains the [supply](https://lmeow.org/supply) and [the door](https://lmeow.org/the-door) between the coin and the LMEOW token.
- **The door programs are not in this repository.** They stay private, because the door holds real coins and tokens. What the door does is public. Its prices, limits and waits are written out in [the door docs](https://lmeow.org/docs/door), and [the door page](https://lmeow.org/door) shows what is left for the day in both directions.
- **Some comments in the code point at files that are not here**, such as `docs/SPEC.md`. That is our working specification. It is not published yet. The code is unchanged from what runs on the network, comments included.
- **The desktop wallet is for Windows only today**, and the file is not signed, so Windows shows a warning the first time you start it. On Mac and Linux the wallet runs from source.

## Stay safe

- Your 24 words are your wallet. Nobody from LMEOW will ever ask for them. Anyone who asks is a thief.
- Download the wallet only from [lmeow.org](https://lmeow.org/docs/wallet), or build it from this code.
- Found a hole? Read [SECURITY.md](SECURITY.md) and tell us in private first.

## Join in

Talk to us on [Telegram](https://t.me/join_lmeow). Run a node. Point a miner at the pool. Read the code and tell us what you find.

## License

The code is released under the [MIT license](LICENSE), like Bitcoin and Dogecoin.

The fonts in `src/skin/fonts` keep their own license, the SIL Open Font License. The LMEOW name, logo and pictures are not part of the MIT license.
