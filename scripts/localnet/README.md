# Local regtest network

Run from the project folder:

```
npm run localnet
```

It starts these programs as separate processes, all bound to 127.0.0.1:

| program | where |
|---|---|
| node1 | API http://127.0.0.1:29332, peer port 29333 |
| node2 | API http://127.0.0.1:29342, peer port 29343, connects to node1 |
| node3 | API http://127.0.0.1:29352, peer port 29353, connects to node1 and node2 |
| checkpoint signer | `--dev` keys, watches node1 |
| solo miner | 1 thread, mines on node2 |
| pool | miners on port 9340, status page http://127.0.0.1:9341, uses node3 |
| pool miner | 1 thread, mines through the pool |
| monitor | http://127.0.0.1:9350/ and the explorer at /explorer |

Everything is written under `data/localnet/`: one folder per node, the signer state, the pool database, the monitor alerts, and a log file per program in `data/localnet/logs/`. The pool and monitor config files are created there on the first run and reused after that. Delete `data/localnet/` to start again from genesis.

What you should see: after the nodes answer, a table every 5 seconds.

```
node   height  tip               checkpoint  peers  alarm
node1  37      0004a1f3c2d9e8b1  30          2      no
node2  37      0004a1f3c2d9e8b1  30          2      no
node3  37      0004a1f3c2d9e8b1  30          2      no
all 8 programs running
```

Heights rise by about one every 2 seconds. All three nodes show the same tip within a second or two. The checkpoint column moves to each multiple of 10 once the tip is 2 above it. Peers is 2 on every node. Alarm stays "no".

Press Ctrl+C once to stop. Each program gets 10 seconds to stop by itself, then the script ends whatever is left and prints every exit code.

The founder keys on regtest are public development keys. Never connect this network to anything outside this computer.
