# Run a node

A node keeps its own copy of the chain and checks every block itself. It holds no coins and no key. The more people run one, the harder the network is to stop.

## What you need

- A computer or a small server that stays on. Windows, Mac or Linux.
- [Node.js](https://nodejs.org) 24 or newer.
- Disk space that grows with the chain. A node can drop old block bodies to stay small.

## Start it

```
git clone https://github.com/legendarymath/lmeow.git
cd lmeow
npm ci
node src/node/main.ts --network main --connect seed1.lmeow.org:9333,seed2.lmeow.org:9333
```

The node connects to the two seed nodes, downloads the chain and checks every block. Its data goes into `data/main` in the folder you started it from. Stop it with Ctrl+C. It picks up where it left off the next time.

Check on it from a second window:

```
curl http://127.0.0.1:9332/status
```

`height` is the block it has reached. `peers` is how many other nodes it is connected to. `genesisId` must be `2ea72e48792e1389539f88cc6e7eb2708ed12c548847692d7a0d04cc71ed227e`.

## Update a node from before block 1380

The rules of the main network changed at block 1380. A node from before the change refuses that block and stops at block 1379. Stop the node with Ctrl+C, then run this in the `lmeow` folder:

```
git pull
npm ci
```

Start the node again with the command you used before. It keeps its data folder and goes on from block 1379. `auxSwitchHeight` in `/status` must be 1380.

In one case the new node refuses to start. If you mined on the old node by yourself, its folder can hold old blocks at height 1380 or above. The node then prints `node failed to start`, says that the data folder holds blocks of the old rules, and ends with `Start this node with a fresh data folder.` Rename the folder `data/main` and start the node again. It downloads the chain from the seed nodes. The old blocks and their rewards are not part of the network's chain.

## Let other nodes reach yours

Out of the box a node only connects outward. To also accept connections, listen on every network card and open port 9333 in your firewall or router:

```
node src/node/main.ts --network main --p2p-host 0.0.0.0 --connect seed1.lmeow.org:9333,seed2.lmeow.org:9333
```

Leave the web port 9332 on `127.0.0.1` unless you know why you want it public. If you do open it, put a web server with a request limit in front of it.

## Keep it small

```
node src/node/main.ts --network main --prune --connect seed1.lmeow.org:9333,seed2.lmeow.org:9333
```

With `--prune` the node keeps full blocks for the newest 20,160 blocks only, about 14 days. It still checks everything. `--prune-keep <n>` keeps more.

## The options

These are the ones you will use. The full list is one command away:

```
node src/node/main.ts --help
```

| Option | What it does |
|---|---|
| `--network <name>` | `main`, `testnet` or `regtest`. Without it the node starts on `regtest`. |
| `--data <dir>` | Data folder. Default `./data/<network>`. |
| `--connect <host:port>` | Peers to stay connected to, separated by commas. |
| `--p2p-host`, `--p2p-port` | Where the node listens for other nodes. Default `127.0.0.1` and, on main, 9333. |
| `--rpc-host`, `--rpc-port` | Where the node answers web requests. Default `127.0.0.1` and, on main, 9332. |
| `--no-p2p` | Talk to no other node. |
| `--block-max-bytes <n>` | Size of the blocks this node builds for miners. Default 1,000,000. |
| `--prune`, `--prune-keep <n>` | Drop old block bodies. |
| `--clear-alarm` | Clear a stored alarm and exit. Read the next section first. |

## If the node raises an alarm

A node raises an alarm when it sees two signed checkpoints for the same height, a checkpoint that fights with history it will not undo, or a checkpoint that names a block it found invalid. A node started with `--prune` also raises it when a rewrite would need blocks it has already dropped. It then refuses every rewrite that reaches below the disputed height. `alarm` in `/status` says why.

Do not clear it blindly. An alarm means something happened that should never happen. Ask in the [Telegram group](https://t.me/join_lmeow) what others see first. `--clear-alarm` is for after you know.

## Read the chain from your own programs

Every answer is JSON. Large numbers travel as text, bytes as hex. Keep the connection open until the answer has come. A client that closes its sending side right after the request may get no answer to a long read.

| Request | Answer |
|---|---|
| `GET /status` | Height, newest block, difficulty, peers, supply, alarm, first block |
| `GET /block/<height or id>` | One block. Add `?full=1` for the full transfers. |
| `GET /tx/<id>` | One transfer and where it is |
| `GET /account/<address>` | Balance and counter of an address |
| `GET /address/<address>/txs?limit=50` | The transfers of an address, newest first |
| `GET /checkpoints/latest` | The newest signed checkpoint |
| `POST /tx` with `{"hex": "..."}` | Sends a signed transfer |
| `GET /mining/template?miner=<address>` | A block to mine on |
| `POST /mining/submit` | Hands in a mined block |
| `GET /peers` | Connected, known and banned peers |
| `GET /events` | A live stream of new blocks, checkpoints and alarms |

The reading routes also work against the public node at `https://node.lmeow.org`, without running anything. Please keep it gentle. It slows down anyone who floods it.

## Run an explorer

The explorer and the monitor are one program. It needs a node to read from.

Write a file named `explorer.json` in the project folder:

```json
{
  "network": "main",
  "nodes": [{ "name": "my node", "url": "http://127.0.0.1:9332" }],
  "port": 9350,
  "dataDir": "data/monitor"
}
```

Start it and open `http://127.0.0.1:9350/explorer`:

```
node src/monitor/main.ts --config explorer.json
```

`node src/monitor/main.ts --help` lists every field.

## Try everything on your own computer first

```
npm run localnet
```

This starts three nodes, a checkpoint signer, a miner, a pool, a pool miner and the explorer, all on `127.0.0.1` with play coins and blocks every 2 seconds. [`scripts/localnet`](../scripts/localnet) says what you should see.
