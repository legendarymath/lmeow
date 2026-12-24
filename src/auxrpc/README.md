# The LMEOW pool bridge

This program lets a Scrypt pool that already merge mines Dogecoin add LMEOW. Pool software talks to a coin through Dogecoin style JSON-RPC calls such as `getauxblock`, `createauxblock` and `submitauxblock`. The LMEOW node does not speak that. The bridge does. You run it next to your own LMEOW node and point your pool at it.

It also holds your pool's payout key and pays miners with it. Treat the machine it runs on like a wallet.

Merged mining starts at one block height, `auxSwitchHeight`. On the main network that is block 1380, and the chain is past it. Below that height every merged mining call answers error -1 "getauxblock method is not yet available". On testnet and regtest the height is set by hand, on the node and in the bridge settings, so the bridge can be set up and tried there first.

## What it talks to

- Your pool connects to it on 127.0.0.1, port 9342 on main (19342 on testnet, 29342 on regtest).
- It connects to one LMEOW node, the address in its settings, `http://127.0.0.1:9332` by default. It opens no other connection of any kind. The hashblock publisher, when it is on, only listens.
- For a new key, start the bridge once before funding the key, and beside a synced node. A key that already holds coins is refused on a new data folder. See "Whose journal it is".
- Run that node without pruning. The bridge refuses to start beside a node that prunes, because such a node cannot say whether an old transfer exists.

## Make the payout key

The key file is an ordinary LMEOW wallet file, made by the LMEOW wallet:

    node src/wallet/main.ts new --network main --wallet bridge-key.json

Write the 24 words on paper and keep them away from the pool machine. The wallet asks for a password for the file. The bridge asks for that password once when it starts, with hidden input on a terminal. It keeps only the key in memory. The password is never read from a setting, an argument or an environment variable. Without a terminal it reads one line from standard input.

## Settings

One JSON file. Only `network`, `rpcUser`, `rpcPassword` and `keyFile` are required.

    {
      "network": "main",
      "rpcUser": "pool",
      "rpcPassword": "at least 16 characters, long and random",
      "keyFile": "bridge-key.json"
    }

| field | meaning | default |
|---|---|---|
| network | main, testnet or regtest | none |
| nodeUrl | your LMEOW node's API | http://127.0.0.1 and the node's port |
| bindHost | where the bridge listens | 127.0.0.1 |
| port | its port | the node's port plus 10 |
| rpcUser, rpcPassword | the login your pool uses. The password needs 16 characters or more | none |
| keyFile | the wallet file of the payout key | none |
| dataDir | folder for the journal `auxrpc.sqlite`, on a local disk. If you move the settings file, move this folder with it | auxrpc-data next to the settings file |
| allowedHosts | Host header values a request may carry | 127.0.0.1, localhost and [::1] with the port |
| allowFrom | client addresses that may connect, to the RPC port and to the publisher | 127.0.0.1 and ::1 |
| zmqPort | port of the hashblock publisher. Absent: no publisher | none |
| zmqHost | where the publisher listens | 127.0.0.1 |
| zmqMaxPerAddress | subscribers the publisher takes from one address, 1 to 32 | 8 |
| maxRecipients | addresses one sendmany may name, 1 to 10,000 (see "For pool operators") | 2000 |
| holdSeconds | how long a payment waits for a node that is syncing or behind the journal, and how long an unclear submit waits to ask the node again, 16 to 60 (the bridge refuses to start below 16, so a payment outlasts one node timeout of 15 s. A solved block is handed over at least twice whatever the hold is). Keep it well under the pool's own timeout | 20 |
| auxSwitchHeight | regtest and testnet only, for a rehearsal on a closed machine: the switch height the node was started with. Refused on main | none |

If `bindHost` is anything but 127.0.0.1, localhost or ::1, both `allowedHosts` and `allowFrom` must be set. The same holds for `zmqHost` and `allowFrom`. The login travels in plain HTTP, so keep the bridge on the same machine as the pool or behind a tunnel you trust.

Start it:

    node src/auxrpc/main.ts --settings auxrpc.json

It prints one line per event. Stop it with Ctrl+C.

It refuses to start in four cases, each with its own line. The journal in the data folder is not the one of this key (see "Whose journal it is"). Another bridge or a release command already uses the data folder (see "One key, one bridge"). The node is not on the network of the settings. The node prunes old blocks: a pruning node cannot say whether an old transfer exists, so the bridge could not tell a paid transfer from a lost one. Run the bridge beside a node that keeps every block.

## Pointing a pool at it

Chain id 77. Addresses are bech32m and start with `lmeow1` on main (65 characters), `tlmeow1` on testnet (66). A pool that checks addresses with Base58 or a fixed pattern needs our check added in its code. There is no coinbase transaction in an LMEOW block. The reward goes straight to the address in the block header.

Yiimp (from reading its source, not run against this bridge). Add LMEOW as an aux coin with the bridge's address, port, user and password. Yiimp calls `getauxblock` with no parameters, so the reward goes to the bridge's own address, and pays miners with `sendmany`.

The Go pool `dreams-money/merged-mining-pool` at commit 4588b71. It ran against Dogecoin Core 1.14.9 on regtest on a closed machine, and all 1,746 of its calls were recorded (`ops/rehearsal/recorded_real/`). The bridge's tests send each of them again, in order, and the bridge answers every one with the same HTTP status and the same shape. The pool program itself has not been run against this bridge yet.
- Turn the publisher on with `zmqPort`. This pool does not start without a `hashblock` publisher for every chain and fetches new work only on its messages. Give it `tcp://127.0.0.1:<zmqPort>` as the chain's ZMQ address.
- It needs a chain entry for LMEOW in its code (`bitcoin/chain.go` and a copy of `bitcoin/dogecoin.go`), with our address check. See "Putting LMEOW in Dogecoin's place" in `ops/rehearsal/README.md`.
- `reward_to` is the bridge's own address (`getaccountaddress ""`). The pool pays miners from it with `sendmany`.

No other pool program has been run against this bridge or recorded. Other pool programs, closed ones included, have not been read. Test yours on testnet first.

## The hashblock publisher

With `zmqPort` set, the bridge reads its node's tip once a second and sends one message for each new tip, as Dogecoin's `-zmqpubhashblock` does: ZMTP 3.0, the NULL mechanism, socket type PUB. Each message has three frames: the text `hashblock`, the 32 bytes of the block id in the order `createauxblock` writes its hash, and a 4 byte little endian counter that starts at 0 and goes up by one for each message. A block a pool submits through the bridge is announced at once.

For the Go pool the publisher matters as much as the RPC port. A pool that hears of no new tip keeps mining on the old one, and every share it finds there is lost.

- An address outside `allowFrom` is closed at once.
- A connection that has not finished the handshake waits among at most 8 such. A newer one closes the oldest, and each has 5 s.
- A subscriber that has finished it counts against 8 per address (`zmqMaxPerAddress`) and 32 in all. A subscriber that is in is never closed to make room. Past either cap the newcomer is refused, and the summary line counts it as `newcomer refused`.
- A subscriber that sends something malformed is dropped, so is one with more than 256 KiB waiting to be read and one whose socket fails a write. Every socket has TCP keepalive, so a subscriber whose machine vanished is closed by the system after some minutes. There is no ZMTP heartbeat.
- So a local process that takes every place before the pool connects keeps the pool out until it lets go. Such a process is already inside the pool's own machine. When a newcomer is refused because its address holds every place, the bridge writes `PUBLISHER REFUSED A SUBSCRIBER` at once, also into `alerts.log`: if that subscriber is the pool, the pool gets no new work and mines stale blocks. Later refusals are summed up in at most one line an hour that says how many were refused since the last line, and the bridge writes what is left when it stops. Treat the publisher port with the same care as the RPC port: nothing untrusted on the pool's machine, and `allowFrom` kept to that machine.
- Every subscriber gets every message. It has been tested against a subscriber written from the ZMTP text, not yet against a ZeroMQ library.

## What is answered

Merged mining:
- `createauxblock address`: a block that pays that address. Fields `hash`, `chainid`, `previousblockhash`, `coinbasevalue` (paws), `bits`, `height`, and the target twice, as `target` and `_target`, 64 hex digits in little endian order.
- `getauxblock`: the same, paying the bridge's own address. Both calls share one cache, so one never breaks a block the other handed out.
- `submitauxblock hash auxpow` and `getauxblock hash auxpow`: true when the node took the block, false when the proof fails for a block still in the cache. A hash the bridge does not hold is -8 "block hash unknown". That includes a block already taken and a block outside the bound below. A block the bridge still holds goes to the node even when it was built on an older tip, and the node's answer decides. Hex that is not a proof is -1, with Dogecoin's text.
- One block is handed out per payout address at a time. It is built again when the tip changes, when the mempool changed and more than 60 s have passed, and when the difficulty rule steps down.
- A block once handed out stays submittable. What the bridge believes about the tip only picks the next block an address gets, never removes one already given. A block leaves the bridge's memory only by this bound, which `src/auxrpc/auxblocks.ts` holds: a block below the height of the latest template received goes, since the node built that template on a newer tip and drops every template of an older tip. Among blocks that are not on the current tip at most 1,024 blocks and 1 MiB are kept, and the oldest go first. A block on the current tip is never pushed out by a count. Those are bounded instead by the bridge's own limits, 4,096 payout addresses, 4,096 blocks and 8 MiB. The bridge relies on the node's promise that a template handed out for the current tip is never dropped before the tip changes, and on no count of the node's store. At a bound a known address keeps its block and a new address is refused with `payout address limit reached` and a `PAYOUT ADDRESS LIMIT` line, at most once a minute. A block the node took, or called a duplicate or an unknown template, goes too. A submit the node refuses as an unknown template while its tip is unchanged answers -8 and writes `BLOCK REFUSED ON THE CURRENT TIP` with the node's code and words, and no guess at a cause.
- The node keeps its templates in memory only. The bridge holds the node's event stream open, and a node that restarts ends it. The bridge then forgets every block. Until the stream is open again it builds a new block for every call. When it opens, the tip is announced again on the publisher, so the pool asks for new work at once.
- A submit the node answers with `unknown-template` is -8, and the bridge forgets that block. That holds for a node of this chain that is not syncing and holds the block's parent. From any other node it is unknown, see "Solved blocks and the journal". It reads the tip again. If the tip is still the parent of that block, the node dropped its templates, and every address gets a new block on its next call. The blocks handed out stay with the bridge and the node judges each one. A block is always filed under the tip its own template was built on, not under the tip of an earlier status read.
- Tip changes are ordered by when each status read started, never by height. A slow read that started before the one that set the tip cannot empty the cache.
- No peers is -9, a node that is still syncing is -10.
- `getblocktemplate` answers only `previousblockhash` and `height`. Pools call it on an aux chain as a health check after a failed submit, and some drop their own block when it fails. A block cannot be built from it.

Errors come back with HTTP 500, an unknown call with HTTP 404, a wrong login with HTTP 401, as Dogecoin answers them.

Chain, from the node: `getblockcount`, `getbestblockhash`, `getblockhash`, `getconnectioncount`, `getblock`, `getblockchaininfo`, `getinfo`, `getmininginfo`, `getdifficulty`, `getnetworkhashps`, `validateaddress` (checks the bech32m checksum, an invalid address is `{"isvalid": false}` alone).

`getdifficulty` and every `difficulty` field use the Scrypt convention, 0xffff times 2^208 divided by the target, so pool statistics read right. LMEOW's own difficulty is that number times about 2^32.

Wallet, from the key file and the journal: `getbalance`, `getaccountaddress`, `sendtoaddress`, `sendmany`, `gettransaction`, `getrawtransaction` for the bridge's own payments, `listtransactions`, `listsinceblock`.

`listtransactions` asks the node for no more rows than it answers. `listsinceblock` answers every transfer above the block it is given. A block that a reorg took off the best chain counts from the fork point, as in Dogecoin. When more than 500 of them would have to come from the node at once, it answers those up to a lower block and gives that block as `lastblock`, so the next call goes on from there. A single block with more than 500 transfers of the bridge's key, which anyone can help make by sending to its address, is read whole from the node's block itself, so a pool that follows `lastblock` always moves on. A transfer after the key's first is 3,403 bytes, so a block of the default template size, 1,000,000 bytes, holds at most 293 of them, and one at the 4,000,000 byte limit at most 1,175.

## How payments work

- LMEOW pays one address per transaction. `sendmany` to N addresses makes N transfers with consecutive nonces. For one address it answers the real txid. For several it answers a batch id, the sha3_256 of the txids. `gettransaction` of a batch id lists the txids under `txids`. The explorer does not know batch ids.
- The fee comes from the bridge's balance, never from what a miner receives: 0.05355 LMEOW for the key's first transfer, 0.03403 LMEOW for each one after.
- Amounts are read from the digits sent. More than 8 decimals, or more than every coin there can be, is -3 "Invalid amount". Too little balance is -6 "Account has insufficient funds".
- Every transfer is signed and written to the journal before it goes to the node. If the program stops in between, it sends the same signed bytes at the next start and signs nothing new. The chain applies one transfer per nonce, so sending the same bytes again never pays twice. What can pay twice is a release by hand of a transfer whose bytes had already left, see below.
- A second `sendmany` with the same recipients is a second payment, as in Dogecoin.
- `gettransaction` adds `lmeow_state`: `waiting` (signed, the node has not taken it), `sent`, `mined`, `confirmed` (deeper than any reorg), `failed` or `released`. Each entry of `details` carries the state of its own transfer.

| gettransaction of | confirmations |
|---|---|
| a transfer waiting or sent, not mined | 0 |
| a mined transfer | its block's confirmations |
| a transfer that failed or was released | -1, Dogecoin's mark for a transaction that will not confirm |
| a batch id | -1 when any member failed or was released, else 0 while any member waits, else those of its last transfer (the Go pool never asks about a payout id) |
| a block this bridge submitted, on the best chain | its confirmations, never below 0 |
| a block this bridge submitted, off the node's best chain, that can still come back (still waiting) | 0, category `immature`, top level amount 0, getblock 0 |
| a block this bridge submitted that cannot come back | 0, category `orphan`, getblock -1 |

A block is orphan only when the node's best chain holds a different block at its height and the node calls that block settled, and only when the node answers for this network and genesis and does not say it is syncing. Every other block off the best chain is still waiting: a node that is behind or has not seen it, another block there that is not settled yet, a pruned answer at that height, a node of another network, a syncing node, or a failed second read. A block submitted before the journal kept headers, and unknown to the node, is -5.

Every count above is at most 10 while the node does not call that block settled (the node's `settled` field: under a signed checkpoint, or deep enough that replacing it needs far more work). A node without the field is older than its round 6. Then more than 10 counts as settled, the launch day rule, and the bridge says so in one line at start.

## What sendmany promises here

In Dogecoin a `sendmany` is one transaction, paid in full or not at all. Here it is one transfer per address, so for a while it can be paid in part.

With the Go pool `dreams-money/merged-mining-pool` an error costs real coins. It puts every miner that is due on one chain into one `sendmany`. On any error, its own timeout included, it stops the round and resets no balance, so the next round pays the whole list again, and the other chain too. A queue of signed transfers costs nothing: the key keeps the coins until the node takes them. So the bridge answers an error only when it cannot keep the promise later.

- The answer is the id as soon as every transfer of the request is signed and written to the journal. Nothing of the request has been sent at that moment. The id means the bridge has committed to paying the whole list.
- After the answer one sender sends the journal in nonce order, the new transfers behind every one that waits already. The sender holds nothing a payment request needs. A second `sendmany` is signed and answered while a send is still waiting on the node, so a slow or hanging node never delays an answer.
- A transfer the node refuses, for example because its mempool is full, stays in the journal and is sent again in nonce order every 15 s. A new `sendmany` is still taken meanwhile and signed above the queue. While the queue waits, the line `payments waiting` says how many transfers wait and on what, at most once a minute.
- A transfer is given up only when the chain can never apply it. Either its nonce was used by another transaction, or it was signed for the other key era and the switch lies more than 10 blocks deep. The bridge then writes one line that starts with `PAYMENT NEVER MADE` and names the address and the amount. The pool believes that amount is paid. Search the log for that line and pay it by hand.
- Errors come only before anything reaches the journal: a bad address, a bad amount, more addresses than the maxRecipients setting (-8, the text names the limit), too little balance for every waiting transfer and this request (-6), another spender of the key (-4), a nonce left free below waiting transfers (-4, see below), a caller that hung up, or a node that cannot be read.
- Signing is about two thirds of the answer time. Signing stops for the other calls after every 20 signatures, so a found block's submit or a health check is answered meanwhile. The signed bytes of a list of more than 100 transfers go to disk ahead of the journal write, 100 at a time, with other calls answered in between. Then one small write puts the whole list in the journal, all of it or nothing, about 0.01 ms per transfer. Bytes of a list that was dropped are never sent. They are taken out again, at the latest at the next start.
- Requests are signed one after another, so a second call waits until the first is signed and journaled. The answer times are in "For pool operators" below.
- A caller that hangs up after the journal is written, and before the answer reaches it, is still paid. If it then sends the same list again, that is a second payment. Dogecoin has the same window between writing its transaction and answering. Keep the timeout well above the answer times above, so the window stays small.

Watch these in the log and on the chain: the `payments waiting` line, the loud lines, and the key's balance. The loud lines are also appended to `alerts.log` in the data folder, so they survive a closed console. They are `PAYMENT NEVER MADE`, `PAYMENT WATCHED`, `PAYMENTS BLOCKED`, `JOURNAL FAULT`, `PAYMENT LIST REFUSED`, `BLOCK STILL WAITING`, `BLOCK REWARD NOT SAVED`, `PAYOUT ADDRESS LIMIT`, `BLOCK REFUSED ON THE CURRENT TIP`, `NODE BEHIND THE JOURNAL`, `BLOCK OUTCOME UNKNOWN`, `BLOCK FOUND AFTER ITS ANSWER`, `ANSWER NOT DELIVERED`, `ANSWER MAY NOT HAVE GONE OUT`, `PAYOUT LEFT THE CHAIN`, `PAYOUT MARK WITHOUT PLACE`, `SEND QUEUE STOPPED`, `PRUNING NODE`, `WRONG NODE`, `WRONG JOURNAL`, `PAYMENT WRITE UNKNOWN`, `BLOCK ANSWER NOT DELIVERED` and `PUBLISHER REFUSED A SUBSCRIBER`. A test checks this list against every such line in the code. A closed or failing standard output or standard error never stops the bridge.

`BLOCK REWARD NOT SAVED` means the node took a block and the journal failed to write its reward row. The pool was told true, the bridge enters the JOURNAL FAULT state and writes the row at the next submit or resend tick once the disk works. Until then `gettransaction` of that block is answered from the node's block and `listsinceblock` leaves it out. The hand over row of the block stays, so after a restart the bridge finds the block again, writes the reward row and gives a `BLOCK FOUND AFTER ITS ANSWER` line. The pool was told true for such a block, so do not credit it again.

A submit whose answer from the node is lost, or that the node refuses because it holds the block already, is answered true when the node holds the block and the journal has no row for it: the pool's work made it.

`JOURNAL FAULT` means a write to the journal failed. If the request had reached the file anyway, its id was answered and it is sent. If the journal can be read, takes one small write after the fault and does not hold it, the caller got an error and nothing of it was written down. If the journal cannot be read or written either, for about a second, nobody can tell. The answer is then the id, since the payment may be sent, and `PAYMENT WRITE UNKNOWN` names it at once and hourly and says what to do. As soon as the journal can be read, the bridge says which of the two it was: a plain line when the payment is there, `PAYMENT NEVER MADE` when it is not. From then on every new payment request is refused with a fixed text until restart, before anything is read or signed. Blocks, reads and the sending of what the journal holds go on. If the failed write cannot even be taken back, the bridge reads, sends and marks nothing from the journal until that works, since it would act on rows no restart keeps. Solved blocks still go to the node. The line repeats once a minute. Check the disk, free space and the journal file before the restart.

The log names only codes this bridge knows. Any other code is written as "a code this bridge does not know", and no text the node or a caller sends is put in a line. Keep the key funded above what a round pays, or the next round is refused with -6.

A nonce left free: a transfer that failed for its era, or one the operator released, can leave a nonce that no waiting transfer holds, with waiting transfers above it. The chain cannot pass such a hole, so the bridge signs nothing new while it exists. It is seen when some nonce from the account's nonce up to the next nonce is held by no waiting transfer of the journal. It ends when the sender gives up the transfers above it (a whole list of the other era fails together), or when the operator releases them with the release command below. The next payment then fills the hole.

## For pool operators

What the Go pool `dreams-money/merged-mining-pool` at commit 4588b71 does, read in its source and seen in a run against this bridge (docs/design/MERGED_MINING_REHEARSAL_LEG2.md):

- Every pending payout of a chain goes into one `sendmany`. There is no batch size and no setting for one.
- One `timeout` per node covers `createauxblock`, `submitauxblock`, `getblock`, `gettransaction` and `sendmany` alike.
- It sends one `sendmany` per chain, and it resets the balances only after every chain's call succeeded. An error or a timeout on LMEOW's call leaves every balance in place, and the next round pays every chain again, also the chains that were already paid. A refused list costs as much as a timeout.
- It never has two `sendmany` calls for one chain in flight. It tries again one payout interval later with a new list.
- It asks `getblock` and then `gettransaction` of `tx[0]` for every pending block on every round. Any error from either stops that round's block updates and payouts on every chain. This bridge answers both for every block it submitted, in every state (see "Rewards").
- A share found while the bridge is down loses the pool's blocks on both chains for that share.

Answer times of one `sendmany`, against a local test node, journal on disk:

| list | answer, this computer | answer, rented test machine | longest stop, rented, other tests beside it |
|---|---|---|---|
| 500 | 0.7 s | 1.0 s | 0.3 s |
| 2,000 | 2.4 s | 3.5 s | 0.3 s |
| 5,000 | 6.2 s | 9.2 s | 0.6 s |
| 10,000 | 18.8 s | 18.8 s | 0.6 s |

A list behind another one waits for it, so its answer comes about twice as late. The Go pool never sends two at once. The longest stop is the longest time the bridge answers nothing, a found block's submit included. It was 2 s for 5,000 before the bytes were written in parts (2026-12-23). 10,000 is the largest list measured to work and the upper limit of the setting. The process held at most 2.8 GB during these runs, the test node and the earlier cases in the same process included. Sending the list afterwards takes about 3 ms per transfer on the rented machine and 15 ms on this computer against the test node, mostly the two journal writes per transfer. A real node holds at most 5,000 transfers in its mempool and a block takes at most 1,175 of them (293 at the default template size), so a list of 10,000 needs at least 9 blocks to be mined, and the bridge waits for room while the node is full.

The rules:

- Set the pool's `timeout` for the LMEOW node to at least three times the answer time of your largest list. 60 s covers the default of 2,000.
- Set maxRecipients above your largest list. A longer list is refused before anything is read or signed, and the bridge writes `PAYMENT LIST REFUSED` with the count and the limit, at most once a minute, also into `alerts.log`.
- Run one bridge per pool process.
- Keep the bridge under a supervisor that restarts it, for example a system service with restart on failure.

Set the pool's maturity depth (the Go pool's immature or unlock depth) to 11 or more. We suggest 20. With a depth of 10 or less a pool pays for blocks that can still be dropped, and no setting of the bridge can prevent that. After a long silence blocks can come many a second at a cut difficulty, and a run of dozens of them can still be replaced by a branch with more work. So the bridge shows at most 10 confirmations for any block or transfer the node does not call settled, and the full count once it does.

The count is what the node says at the moment of the call, and it can fall: a block shown with 25 can show 10 a minute later, when a reorg takes it off the best chain, a checkpoint steps back, or the tip's difficulty rises against the work above it. The Go pool takes that without harm. It asks again every round, sets its progress from the count while the category is `immature`, and acts once, when the category turns `generate` (unlock.go:83-96). The bridge answers `generate` only from 20 confirmations on, so only for a block the node calls settled. A block the pool already marked confirmed is not asked about again, and the settled rule is what keeps such a block on the chain. For this pool the maturity depth is that 20 of the bridge, not a pool setting.

## One key, one bridge

Run one bridge for one key, and let nothing else spend from that key. Two spenders sign the same nonces, and the chain applies only one of each pair, so a payment the pool counts as made is never made.

- The journal is its own lock. The bridge and the release command open it in SQLite's exclusive locking mode and hold the operating system's lock on the file for the life of the process, so a second process on the same journal stops at start with a clear line, whatever else happens. Before that they take the same kind of lock on the small file `bridge.lock.sqlite`. The system gives it back when a process dies, so a killed bridge never keeps its folder, also when its process id belongs to another program by now. The file `bridge.lock` names the holder's process id and host for the message. One written by another host is never taken over.
- Keep the data folder on a local disk, never on a shared or network folder. The operating system's file lock is not reliable across machines on many network file systems, and a process id from another machine cannot be checked here.
- Before it signs, the bridge compares the node's next nonce with its journal. Every transfer of the key the node holds should be one of the journal's, so the node's next nonce is at most the bridge's next nonce. If it is higher, nothing is signed and the answer is -4. The bridge reads the account once more after signing and drops the signatures if the node's next nonce rose above the journal meanwhile. Its own waiting transfers never trip this.
- These checks find another spender only once its transfer reaches the node and lies above what the journal signed. Two spenders that sign at the same moment are not caught, and neither is a stranger's transfer that takes a nonce one of ours waits for. That one shows when the chain applies it, as a `PAYMENT NEVER MADE` line for ours. Hence the rule.

## Whose journal it is

The journal keeps the payout address, the network and the genesis id it was made for, and the nonce the key had then. Every start compares them, before anything else of the journal is used. When something does not fit, the bridge writes `WRONG JOURNAL`, also into `alerts.log`, and does not start.

- **Another key.** The key file was changed and the data folder kept. Put the old key file back, or set `dataDir` to a new folder for the new key. Keep the old folder: it holds what the old key still owes.
- **Another network.** Give each network a data folder of its own.
- **No journal, and the chain knows the key.** The key has made a transfer, has one waiting, or holds coins. Most likely `dataDir` points to a new place, for example because the settings file was moved. Set it back. The old journal may hold payments that the pool counts as paid and that were never sent.
- **No journal, and the node is syncing.** It cannot say whether the key is new. Start again once it is synced.
- **The chain applied transfers of the key that the journal does not know.** The journal is an older copy, or another program spent from the key. Every payment call checks the same again, for a node that was behind and did not say so, and answers -4. One thing lets a payment pass: the node's chain holds a transfer that this bridge signed since its start. Then the journal is the newest one, and what the chain holds above it was made by another program.

If there is no other journal of the key, or you have settled every payment in it by hand, start once with

    node src/auxrpc/main.ts --settings auxrpc.json --new-journal <payout address>

The bridge then goes on from the nonce the chain shows. It refuses the option when the journal already fits, so it cannot stay in a start command and wave the next wrong journal through.

### If the data folder is lost

The folder held every payment the pool was told is paid. The ones the node never got are gone with it, and only the pool's books still name them. The safe way out is a new key.

1. Stop the pool's payouts and the bridge.
2. Look for the folder first. A copy counts only if it was made after the bridge stopped for the last time.
3. Wait until the node shows no waiting transfer of the old key, so what was sent is in the chain.
4. Go through the pool's paid list since the last payout you know is in the chain. Compare each address and amount with the transfers of the old key in the chain. An id of a `sendmany` is not a transfer, so it cannot be looked up. What is not in the chain was not paid: put it back into the balances in the pool's books. Do the same for blocks the pool did not count.
5. Make a new key and give the bridge its key file and a new, empty data folder. Start the bridge once, before funding the key. It needs no option.
6. Move the coins of the old key to the new address by hand, with a wallet that holds the old key. This also uses up the old key's next nonce, so a lost transfer that still sits with a peer can no longer be applied at that nonce.
7. Turn the payouts on again.

Keeping the old key works with `--new-journal`, after steps 1 to 4. The risk is that a lost transfer turns up again at a peer and takes the nonce of a new payment. That new payment then ends as `PAYMENT NEVER MADE` and has to be settled by hand.

What this cannot see: an older copy of the journal that misses only payments the node never got. The chain knows nothing of those. Never put back an older copy.

The answers and release commands stop with a line when the data folder has no journal. They never make an empty one.

## A transfer the node took and now refuses

A transfer the node took once, then lost, for example by a restart or from a full mempool, and now refuses clearly cannot be released, because its bytes may still sit with peers. The bridge sends it again every round, and every later transfer waits behind it. Only this bridge can use its nonce, so it does not end on its own while the node refuses it. New `sendmany` calls are still answered with an id and wait too.

After 10 minutes of this the bridge writes `PAYMENTS BLOCKED` with the transfer, its nonce, the node's refusal code, how many transfers wait behind it and for how long, and what to do. It writes it again every 10 minutes while it lasts, and `PAYMENTS UNBLOCKED` once when it clears.

- `mempool-full`: the node's mempool is full. This clears by itself.
- `insufficient-balance`: the key's balance on the node is short. Fund the key.
- `low-fee`: the fee is below the node's minimum. Check the node's fee setting.

Under the current rules a node refuses bytes it once took only for these passing reasons, or for reasons the bridge ends itself: the nonce was used, or the transfer is of the other key era. A change of the fee rule or of the transfer format on the network would block the queue for good. Such a change needs a new bridge version, with a step that replaces the transfer, before it ships.

## Only its own chain

**The bridge acts only on a node of its own chain, and it asks every time.** One check compares the node's network name and genesis id (`GET /status`) with the bridge's. It runs at start, in every payment call, before every send pass, before any change to a journal row (a mark that a transfer was mined or is done, a failed row), and in front of `createauxblock`, `getauxblock`, `submitauxblock` after the hand over, `getblocktemplate`, `getbalance` and both list calls. On a mismatch nothing is signed, journaled, sent or changed, payment calls are refused after the usual hold, block calls get the Dogecoin shaped error for another network, and one must act line `WRONG NODE` names what the node says and what the bridge expects, then hourly while it lasts. A status that cannot be read changes nothing either.

**A transfer is failed only on proof, the pool's own rule.** When the node no longer holds a sent transfer and shows its nonce used by another transaction, the row stays open with its amount held, in `getbalance` and against new payments, and the line `PAYMENT WATCHED` notes the tip block of that moment. The row is failed with `PAYMENT NEVER MADE` only when this chain's node, keeping every block and not syncing, calls that very block settled. A reorg that gives the nonce back finds the row open, and the same bytes are sent again. While a row is watched the send queue waits behind it: new payments are signed at the next nonces, answered with their ids, and wait, and `SEND QUEUE STOPPED` comes after 10 minutes. A transfer for the other key era is failed only when the node calls the switch block settled.

The bridge is meant for a node of the new version, which answers `settled`. Against an older node it says so at start and counts confirmations above the reorg depth as settled.

## Solved blocks and the journal

The journal knows of a solved block before the node does: a hand over row is written before the first submit. A clear accept turns it into the reward row, a clear refusal removes it. If the bridge stops in between, or the node stores the block after the pool was answered, the row stays open, unlisted. At every start and on every resend tick up to 64 open rows are asked of this chain's node, each tick going on behind the last. A row whose submit is still being answered is left alone. When the node's best chain holds the block, the must act line `BLOCK FOUND AFTER ITS ANSWER` is written first and the reward row after it, so a stop in between gives the line twice, never not at all. It names the block, its height and miner: the journal has no record that the pool was told true. Look for it in the pool's books, and credit its miners if it is not there. A block on a side branch gets no line. When the node calls that height settled with another block, the row goes. At most 1,024 rows stay open.

**A no counts only from a node in step.** That is a node of this chain that says it is not syncing and that holds the parent of the block. The bridge asks before and after it asks for the block. A 404 or an `unknown-template` from any other node, for example one that has just restarted on older data, is unknown. The submit is then held for up to `holdSeconds`, the pool gets an error, the line `BLOCK OUTCOME UNKNOWN` comes, and the row stays open. The row also stays open when an earlier hand over of the block got no clear answer, whatever the node says later.

The reward row also notes whether the pool got its true. When the connection closed before the answer finished, or the bridge stopped in between, the must act line `BLOCK ANSWER NOT DELIVERED` names the block, once. The pool will not ask again, so look for the block in its books.

 A pool that submits proofs of the right form that the node refuses costs two journal writes a submit.

A node code that means taken (`duplicate`, `known`) for a block without an answered reward row is answered true and the row is written, since the block id commits to the header with this bridge's payout. A second submit of a block that has its row gets -8, as in Dogecoin.

**One solved block is answered true once.** In merged mining the hash is the same for every parent share, so a pool can submit one block twice within milliseconds. One hand over runs per block as a rule. A second submit waits for the first one's answer: after a true it gets -8, after anything else it is handed over itself, with its own proof. It waits at most 60 s, and at most 8 submits of one block wait. Past either bound it is handed over at once beside the first, so every proof reaches the node, and still only one of them is answered true. A block named by `BLOCK FOUND AFTER ITS ANSWER` is never answered true either.

**Only the node's own refusal is a refusal:** a 4xx with a code the bridge knows as one. A block the node only weighed (`weighed`, `far-fork`) is answered false, and its hand over row stays open in case the block joins the chain later. Any other answer, a proxy's page or a code the bridge does not know, is unclear. The block is handed over again for `holdSeconds`, the pool then gets error -1, and the hand over row stays open.

A journal that cannot be read or written in the send pass is a journal fault, as a failed write of a payment: new payments are refused until a restart, and `SEND QUEUE STOPPED` says at once, then hourly, that the journal cannot be read or written. The pass is still tried on every tick, so the queue goes on once the read works again.

## When the pool pays twice

The Go pool books a payout round only when every chain's payment call answered. **Any error or timeout on any chain leaves the round uncommitted, and the pool sends the same lists again in its next round, with a little more for each miner.** Dogecoin's and Litecoin's own wallets pay such a list twice, and so does this bridge. There are three cases.

1. **The answer to our `sendmany` did not reach the pool.** The pool's timeout fired, or the connection broke, before the response finished. The journal marks the call when its rows are written, and marks it answered when the response finishes. A response that did not finish gives the must act line `ANSWER NOT DELIVERED`, with the number of addresses, the total, the transfer ids, and the sentence that the pool will most likely pay this list again in its next round. If the bridge stopped between writing the rows and finishing the answer, the next start gives `ANSWER MAY NOT HAVE GONE OUT` for that call. Both repeat hourly until you acknowledge them. The hourly line names the 20 newest such calls one by one and sums up the rest in one line with their count, total and times, so at most 21 such lines come an hour.
2. **Our answer was delivered and another chain's payment failed.** The pool books nothing and sends our list again. **The bridge cannot see this and shows nothing.** Watch the pool's own log for a failed payment on any chain.
3. **Our answer left the bridge and the pool stopped before it read it.** **The bridge cannot see this either and shows nothing.** After a pool crash during payouts, compare the pool's books with the bridge's `listtransactions`.

What to do in case 1: run

    node src/auxrpc/answers.ts --settings auxrpc.json

with the bridge stopped. It prints each such call's addresses and amounts as text and as JSON, a call that a kill left open included. **Lower those balances in the pool's books before its next payout round, or accept a double payment.** Then end the line with

    node src/auxrpc/answers.ts --settings auxrpc.json --ack <id>

Keep the pool's per node `timeout` for the bridge generous (the rehearsal ran with `"60s"`). A payment call can wait up to `holdSeconds` for the node, and a short timeout turns a slow answer into case 1. A payment method inside a JSON-RPC batch is refused before anything is signed, since one payment call must be one response whose finish the bridge can see.

## When the send queue stops

The sender sends the journal oldest nonce first and stops at the first transfer it cannot send, since the later ones cannot be applied before it. When it has stopped at the same transfer for 10 minutes, the must act line `SEND QUEUE STOPPED` names the transfer, its nonce, the reason word for word and how many payments wait behind it, and repeats hourly. Each reason and what ends it:

- The node refuses it with a code it may outgrow (a full mempool, a fee floor): ends when the node takes it.
- The node took it before and now refuses it: also gives `PAYMENTS BLOCKED`, see "A transfer the node took and now refuses".
- The node never took it and refuses it for good: ends with the release command below.
- The node's status cannot be read, or the node is of another chain: ends when the bridge's own node answers. Nothing is sent meanwhile.
- The node gives no clear answer (an error, a timeout, a pruned answer from a node that says it does not prune): ends when the node answers.
- The node does not know a sent transfer and no proof shows it lost: ends when the node holds it again, or the proof comes.
- The mark that the chain applied it stands and the node does not hold it: ends when the node shows the transfer again, or shows a different block at the height it was mined at.

The bridge remembers which of its transfers the chain applied, and refuses payments (`NODE BEHIND THE JOURNAL`) while its node shows less. When it first sees a transfer mined it stores the height and the block id. **That mark is cleared in one place only, on proof that the block left the best chain:** the node answers for this network and genesis, is not syncing, its tip is at or above that height, and its best chain holds a different, unpruned block there. The same proof is asked whether the node no longer knows the transfer or holds it in its waiting list again. Then the line `PAYOUT LEFT THE CHAIN` says which. A node back on older data, with its tip below that height, never clears it. A transfer marked while the block could not be read has its height and no block id. For it the proof is that the unpruned best chain block at that height lists its transactions and the transfer is not among them. A journal written by a bridge of round 7 can hold a mark with no height at all, and that mark goes only when a block holds the transfer again. Until the mark goes payments are refused, a wrong refusal that the pool retries next round, never a second payment, and the must act line `PAYOUT MARK WITHOUT PLACE` names the transfer, its nonce, amount and address, at most once an hour.

The way out of `PAYOUT MARK WITHOUT PLACE`: let the node run synced with its peers. The bridge sends the same bytes again when the node does not know the transfer, so the next block usually holds it, and the bridge then stores its place and takes payments again. If the line repeats for hours, the node's best chain does not take the transfer: look at its nonce. If another transaction used it, `PAYMENT WATCHED` and later `PAYMENT NEVER MADE` follow. Otherwise the node refuses the bytes, and `SEND QUEUE STOPPED` names the reason.

The bridge needs a full node. **A node that says it prunes is refused at start, and while the bridge runs every payment call against it gets an error with the line `PRUNING NODE`, and nothing is signed.** The read is the field `pruned` of the node's `GET /status`, the same read the start makes.

## A transfer the node never took and refuses for good

A transfer the node refuses stays in the journal, and every transfer after it waits behind it. Most refusals end on their own, a full mempool for example. If one the node never took never ends, stop the bridge and run

    node src/auxrpc/release.ts --settings auxrpc.json --txid <txid>

It takes the folder lock and the journal lock, so it does not run beside the bridge. It never signs and never reads the key. It shows the address and amount of the transfer and of every waiting transfer after it, says that the pool counts them as paid and that you must settle them by hand, and asks for the txid once more. Then it marks them released. The bridge never sends a released transfer again, and the next payment uses its nonce.

What the release rests on: the journal marks a transfer as possibly taken before each attempt to send it, and clears that mark only when the node refuses that very attempt clearly and the transfer had never been possibly taken before. Only a transfer without the mark can be released. A transfer the node took, or might have taken because the answer was lost or the bridge died during the send, cannot be released. It ends once the node takes it again or its nonce is used, see "A transfer the node took and now refuses". One case is left: a node that answers a clear refusal and yet passes the bytes on to peers. With the bridge's own node that does not happen. With a node you do not run yourself, release nothing.

## Watch the bridge

With the Go pool, a bridge that does not answer also costs the pool its parent chain's blocks. The pool checks every merged chain before it submits a parent block. When the check fails it drops the share, Litecoin block included. Watch the bridge like the node, and restart it at once if it stops.

## Rewards

The reward of a block is not a transaction. `getblock` lists a reward record first in `tx`. Its id is the block id. `gettransaction` of a block id that paid the bridge's address answers the reward with category `immature` below 20 confirmations, `generate` from 20 on, and `orphan` once the block left the best chain. As in Dogecoin, the top level `amount` is 0 until `generate`, and the reward is in `details`, always as exactly one entry.

A block is never called orphan while it could still return to the chain. After a node restore, on a node that is behind, or during fast blocks after a silence, a block may show as `immature` with 0 confirmations for a while. That is intended: the Go pool only updates its progress and asks again next round (unlock.go:83-96), and nothing stops on its other chains. A block that stays waiting past 100 blocks of the tip or two hours gives a `BLOCK STILL WAITING` line, at most once an hour, naming the block and what the node holds at its height. The bridge believes its node. A node cut off on its own fork cannot be told from the inside, so keep that node well connected.

The bridge carries up to 4,096 payout addresses at once. An ordinary pool uses one, its own.

Never point a running bridge at a node that is not synced, and stop payouts in the pool before moving a node or restoring one. While the node says it is syncing, or shows the payout key at a nonce below the next one after every transfer the chain applied, a `sendtoaddress` or `sendmany` is held and the node is read again every second, for `holdSeconds`. If the node catches up meanwhile the payment goes on as usual. Otherwise it is refused with `The node knows less than the journal of this bridge. Nothing was signed.` and a `NODE BEHIND THE JOURNAL` line, at most once a minute. Any error answer to a sendmany makes the Go pool pay its other chains again in the next round (payer.go 100 to 106), which is why the hold comes first and why payouts should be stopped in the pool.

A submit whose answer from the node is lost is held the same way while the node cannot be asked whether it holds the block. The block is handed over again at each step, and at least twice in all, also when the first hand over ran into the 15 s timeout. If the node still cannot be asked after that, the pool gets the error as before, the bridge writes `BLOCK OUTCOME UNKNOWN` with the block id and height, and it keeps the block's reward row, so `gettransaction` answers for it if the block turns out to be on the chain. This can take 40 s with the default hold, so keep the pool's timeout above that. The Go pool never sends a submit again, so check that block on the node.

The bridge never guesses that a list is a retry. Every `sendmany` that passes the checks is paid as asked, also one equal to an earlier list. See "When the pool pays twice".

`listsinceblock` answers at most 1,000 reward rows, the newest first, since each can cost three reads of the node. When a range holds more, the older ones are left out, `lastblock` still moves to the tip and does not page back to them, and the answer carries a field `rewardsCut` that says so. Ask from a later block or use `gettransaction`. The Go pool does not call `listsinceblock`. Both list calls ask the node about at most 64 transfers still open in the journal, the newest. Older open transfers are answered from the journal alone.

An idle connection of the pool stays open 120 s, longer than Go keeps one for reuse (90 s), so the bridge never closes a connection just as the pool sends on it. At most 64 such connections are kept. Past that the oldest idle one is closed, never one with a call in flight.

A block this bridge submitted stays answerable for ever. At submit time the journal keeps its id, height, payout address, header and reward. The node keeps every block it stored, also one that left the best chain, across restarts. A node that prunes keeps the header and drops the transactions. When the node answers a block of the journal with pruned data, or does not know it at all (a new data folder, another node), `getblock` answers from the journal, with `tx` holding only the reward record and the header fields, and the rule above decides between still waiting and orphan. A block id the bridge never submitted and the node does not know is -5, as in Dogecoin. Blocks submitted before this version have no header in the journal and are answered from the node only. 20 is the payout rule of the LMEOW pool. Consensus does not hold rewards back, so `getbalance` counts them at once.

## What is refused

- `submitblock`, `getwork` and `getmemorypool` are -32601. LMEOW has no coinbase transaction, so pools merge mine only.
- Every call not listed above is -32601.
- `getrawtransaction` of a reward record, or of a transaction that is not the bridge's own payment, is -5. The bridge has raw bytes only for what it signed.
- `getblock` with verbose false is -8. The bridge has no raw blocks.
- `getbalance` with minconf other than 1, `sendmany` with minconf above 1, from an account other than "", or with fees taken from recipients, and `sendtoaddress` with subtractfeefromamount true are -8.
- Parameters by name are -8. Give them as a list.

## Safety

- The bridge listens on 127.0.0.1 unless the settings say otherwise.
- A wrong or missing login gets 401 after a short wait. The login is compared in constant time.
- A request over 256 KiB is refused before it is read.
- Connection slots. An address outside `allowFrom` is closed as it connects. Every other connection waits among at most 16 that have not yet sent one whole request with a good login. A newer one closes the oldest, and each has 3 s. A connection that has finished such a request moves out of that pool, so strangers never take its place. At most 64 of those stay open while idle, each for 120 s. One with a call in flight is never closed for room.
- What remains: someone on an address in `allowFrom`, the pool's own machine for example, who opens connections faster than the pool connects can keep the pool's new connections from ever finishing a request. On the publisher, a process that takes every place first keeps the pool out, see above. Keep `allowFrom` to the pool's machine and nothing else on it that you do not trust.
- Lines a stranger can cause without a login, on either port, are counted under fixed texts, at most 16 kinds and the rest as `other drops`. At most one summary line a minute names the counts. Nothing a peer sends is put in a line, and every line the bridge prints is cut to printable ASCII and 2,000 characters.
- A request with a Host header outside `allowedHosts`, or from a browser page, is refused. So a web page you visit cannot use the bridge, even if your browser could reach it.
- The key file is encrypted. The key is in memory while the bridge runs. Anyone who can read the bridge's memory or log in as its user can spend the pool's balance. Keep only what the next payouts need on this key.
