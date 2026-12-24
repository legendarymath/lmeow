# The pool and the difficulty guard

From the switch height on, a job's difficulty holds only for ntime below the template's `difficultyUntil`. The pool never sends the node a share stamped at or past that border. It logs such a solution as "past border X, not sent".

## The border window runs on the pool's clock

From 5 s before a job's border to 30 s after it, the pool asks the node for a template on every poll. A template still stamped below the border is thrown away. The first template stamped at or past it becomes the new job.

The window is measured with the pool's clock. The node stamps its templates with its own clock. When both run on one machine they read one clock, so the two agree and the cheaper job comes within one poll (1 s on the live config) after the border.

When they run on two machines:

- A node clock up to 5 s ahead is caught early. A node clock further ahead makes the cheaper job come late, by how far the skew exceeds 5 s. The old job still makes valid blocks for miners that stamp below the border.
- A node clock up to 30 s behind is caught when the node crosses. A node clock further behind is caught by the usual 30 s refresh.
- In no case does the pool send a block stamped at or past its job's border.

## Templates thrown away inside the window

While the pool is inside the window, a template stamped below the border is thrown away even when it carries new transactions. Those transactions wait for the next job, at most 35 s.

## An unusable difficultyUntil

A value that is not a whole number of seconds above the template's own stamp is unusable. A numeric string is unusable too. The pool then takes the template as usual and treats the border as unknown. Every block solution goes to the node and the node judges it. One loud log line names the value, and one line says when it is good again. Each of the two lines comes at most once a minute, also when the node alternates good and unusable values. A clock that went back counts as the minute gone. The solo miner does the same.

## How a share is judged

A share is judged and credited at the difficulty its job went out with, as on launch day. A job's threshold never changes after the job is sent, so a hash held back while it was low can never be credited later. A hash that meets the block target is never refused as a low share. It is sent as a block and credited at its job's difficulty.

When the pool itself lowers a share difficulty to the block's ceiling (the fit, at a tip drop, at a border, or with an unusable border), the `mining.notify` right after the `mining.set_difficulty` has clean jobs true. After a vardiff change or a suggested difficulty, in either direction, the notify is not clean, exactly as on launch day.

For a pool operator: after a lower difficulty from vardiff or a suggestion, a machine that applies it at once to the job it already has gets "low difficulty" answers for shares on that job between the old and the new target, until it takes the next job. Launch day behaves the same.

A known property, not answered as stale by decision: after the stall guard lowers the block difficulty on an unchanged tip, a machine that ignores the clean job and keeps stamping the old job below that job's border keeps full credit per share, but each of its hashes has half the chance of being a block (a quarter after the next step, and so on). It gains nothing, and the pool finds a little fewer blocks. The stamp of such a share only has to be at or above the job's own stamp and below its border, which the wall clock never makes impossible, so this lasts until the tip changes or until the job falls out of the connection's last 64 jobs. That is about 30 minutes at one new job per 30 s refresh, and less when borders or vardiff add jobs.

## Where the pool differs from the launch code below the switch

Everything that is not in this list is as on launch day, share credit and every clean flag included.

1. On a new tip whose block difficulty is below a miner's share difficulty, the pool first lowers the share difficulty to the block's own, then sends the job, clean as any job for a new tip. The launch code sends only the job.
2. When vardiff climbs to the block's ceiling at an unchanged tip, the pool sends the exact ceiling. The launch code rounds it to 6 digits, which can land above the ceiling.
3. A hash that meets the block target is never refused as a low share. This only matters where rounding puts the share ceiling a hair below the block target, about 1e-16 of the target at main network difficulties.
4. The ledger check ("Ledger does not match the chain" below) reads from the node at start and before each payout round: `/status`, `/block/<height>`, `/account/<pool>` and `/tx/<txid>`. While the ledger matches it changes nothing else.
5. A block is credited and a payout marked confirmed only once the node calls it settled. An orphaned block is given up only once the block that replaced it is settled, where the launch code gives it up at `confirmations` by count. With `confirmations` of 11 or more this changes nothing below the switch height.
6. The PPLNS window is an amount of work, not a count of shares. The reward of a block is split over the newest shares before it, counted back until their work reaches `pplnsBlocks` (default 2) times the work of that block, and the oldest share in the window counts only for the part that fills it. The launch code took the newest 10,000 shares, so a miner could push honest shares out of the count with cheap shares. The window of each block is fixed when its row is written, in the column `window_work`. Rows written by the launch day pool have none and keep the launch rule of 10,000 shares. The setting `pplnsWindow` is refused with a line that names `pplnsBlocks`, and the pool page says how the split works.
7. The pool reads `/status` once more at start, to refuse a node that prunes (see "The node must keep every block").
8. Robustness changes that never show in a normal play: a request target the status page cannot read is answered 400 (one bad request used to stop the whole process), every Stratum line takes a token and a connection that runs dry is closed, a connection that does not authorize within 30 s or sends nothing for an hour is closed, and the share difficulty is always capped by the block's, also below `minDifficulty`.
9. The stats answer has one more field, `found`, at the end: the pool's blocks among the newest 300 heights, as pairs [height, id], newest first, at most 300. Orphaned rows are left out. With 300 pairs it is about 22 KB. Every other field is byte for byte what it was. A ledger read that fails leaves the field out.
10. The ledger's payouts carry a `proof` column (see "Failed payouts need a proof"), and a refusal that says the template is gone, or a failed read of the node, brings clean jobs at once. A Stratum line over 1024 bytes closes the connection, and an id that is not a whole number or a string of at most 64 characters is answered with id null.
11. The network's reserve address is refused as a username (see "A payout nobody can receive"). A blank line takes a token like any other line. A connection closed for its line rate or for unread output counts as 50 bad messages of its address, so 20 such closes within a minute refuse the address for a minute.
12. Right after a payout round that sent something, the pool asks for one fresh template, so the payouts can be in the next block. After a failed read of the node the waiting payouts are offered again as soon as the node answers, at most every 30 s.
13. Template fetches run side by side. A slow answer never holds back work on a new tip, and an answer that lands after the answer of a later call is dropped.
14. A payout round is signed and written in parts of 200, and shares, jobs and solved blocks are served between signatures. What each address is owed is kept as a running sum in memory, counted from the ledger's own tables at start. The ledger file has no new table for it.
15. `/stats` and `/` are kept for 19 times as long as they took to make, at most 10 s. A quick answer is as good as fresh.
16. When two solutions of one height come in, the second waits. It goes to the node if the node does not take the first.
17. A stop waits for the answer to a block that is on its way to the node and books it. A stop that falls between two tries still makes one more try.
18. A 503 with the node's own JSON and the code `busy` is not a failed read. It brings no clean jobs and no new offer of payouts. The step that asked ends there and is made again at its next turn: the poll at the next poll, a settle pass or a payout at the next block.
19. A solved block the node answers with `unknown-template` was found on work from before a node restart. The pool asks for a new template at once. When that one has the same tip, height, version and transfers as the solved block, the block goes to the node once more under it (see "A block found on work from before a node restart").

## Replacing a running pool

1. With the old pool still running, copy the new code to the server and run the check against the live config and the live ledger: `node src/pool/main.ts --config <file> --check`. It asks for no password, opens no port and writes nothing. It reads the config as a real start would, reads the node (network, version rule, pruning, settled field) and runs the ledger check on a copy of the ledger. The old pool keeps writing, so the copy is believed only when none of the three files (`pool.sqlite`, `-wal`, `-shm`) changed while it was taken and SQLite's quick check passes on it. It tries 5 times. If no clean copy can be had it says "could not take a clean copy of the ledger while the pool writes, run the check again" and exits 1: that is not a ledger problem. The ledger is read as it stood a moment ago, and a real start checks it again. A launch day ledger gets the new `window_work` column on the copy only, which rehearses the real change. Fix every PROBLEM line, then run it again until it says CHECK PASSED. The check cannot show a wrong password or a port in use: only a real start shows those.
2. Stop the old pool.
3. Start the new one and type the key password.
4. In the first minute look for: the start line with the pool address and both ports, a "new job for height" line, no line starting with "MUST ACT", miners joining again ("miner joined"), and the status page answering.

**The way back to the launch day pool is the same ledger, and only when it holds none of the states listed below and the check mode of the new pool passes on it.** Stop the new pool first and look then. The copy of the ledger that check mode was run on is for looking only. No pool may ever start on it: it does not know the payouts the new pool made since, so a pool that starts on it pays them again.

The launch day pool leaves alone what it does not know (`final`, `window_work`, `proof`), reads a `submitted` block like a pending one, and never looks at a failed or a confirmed payout again. So these states need a no:

- A failed payout whose transfer is on the chain, waits at the node, or can still be mined. It would be paid twice.
- A credited block that is not on the chain. Its credits would be paid.
- A payout marked confirmed that the node does not know, or an orphaned block that is on the chain and deeper than `confirmations`. The miners would stay unpaid.
- A pending block past `confirmations` that the node does not call settled. It would be credited and paid at once.

After going back the launch day pool splits every block it credits over the newest 10,000 shares by count, blocks found under the new pool included, and not over twice the work of the block. The sum per block is the same, the split between miners is not. Its own weak moments are back too: it credits by the count of confirmations alone, it loses a block found on work from before a node restart, it keeps an old target for up to 30 s after a guard step, and it marks a payout failed as soon as its nonce is used and the node does not show it.

## The pool knows the version rule

The pool works out from its own params the version a block mined alone must carry at each height: 1 below the switch height, 0x004D0001 from it on, and always 1 while no switch height is set. It checks every template against that. The pool's params come from the network name in its config. On regtest and testnet the config field `auxSwitchHeight` sets a rehearsal switch height, the same as the node's `--aux-switch-height`. Main refuses the field.

A template with another version means the node runs another rule than the pool. A node that was not updated keeps building version 1 blocks at the switch height and above, and every updated node refuses them. Then:

- The pool hands out no work from that template. It drops its current template, so connected miners keep their last job but get no new one. Their shares are answered with code 21, "the pool is paused because its node runs another block version rule". Code 21 is not counted as a bad message, so no miner is cut off or refused. A miner that connects in this state gets its subscribe and authorize answers and no job.
- No block is credited and no payout is signed or sent, since the node may sit on another chain.
- One line starting with "MUST ACT: the node sent a template" names the height, the version found and the version expected. It comes at most once a minute.
- The pool keeps polling. As soon as a template fits, it sends every miner a clean job, logs "node templates fit this pool's rule again", and goes on.

This holds at the switch height itself: the template for height S, asked for when block S - 1 arrives, is the first one checked against 0x004D0001. Below S every template carries version 1 on both sides, so nothing changes there.

Why miners get no work and not the old job: a block from a node on another rule pays nobody on the real chain, so any hash spent on it is lost. With no new job a miner's own failover moves it to a backup pool.

Fix: update the node to the release of this pool. If the pool was the one left behind, update the pool.

## Ledger does not match the chain

At start and before every payout round the pool checks its ledger against the node's best chain:

- Every credited block must be the node's block at its height.
- Every payout marked confirmed must be in a block of the node. On a pruning node its nonce must be used.
- The payouts still waiting must start at the node's next nonce for the pool, with no gap. A waiting type 2 needs the pool's key stored on the chain or a type 0 before it.

A row the node calls `settled` is final. A node without that field counts a row as settled once it is more than `maxReorgDepth` (10) blocks deep. Final is not a promise that a row can never go. A branch with twice the replaced work, a step back under a signed checkpoint, and from the switch height on a plain heavier run across cheap fast blocks can all replace it. So final rows sit in the table `final` and are not looked at one by one again, but the highest of them is checked on every pass, and a final row that went stops payouts. A block id fixes every block below it, so one look covers them all. If that block is not on the node's chain, every row is looked at again and named.

On a mismatch the pool writes one line starting with "MUST ACT: the pool ledger does not match the node's best chain", naming each row that does not match, at most once a minute. No payout is signed or sent while anything does not match. Shares, blocks and crediting go on. The pool repairs nothing by itself, apart from the bookkeeping below.

What it means: the ledger holds blocks or payouts the node's chain does not have. Most often the pool mined on a node that was not updated, or the data folder moved to a node on another chain. It can also be a node still syncing ("the node has no block there"). That case clears by itself once the node has caught up.

The check only reads while anything does not match. It writes only when the whole pass matches, and then only bookkeeping: it marks rows final, moves the anchor, and opens again a confirmed payout that the node itself holds in its mempool (a reorg took it out of a block). Nothing is sent in a pass whose check did not pass, not even stored bytes.

One nonce is one debt. A payout the pool signed always stands. Its debit is never undone, by the pool or by hand, unless another transfer of the pool at the same nonce is settled on the chain. Its bytes are valid on any chain where the nonce fits, and anyone who saw them can broadcast them, so the books assume they land.

- A confirmed payout the node holds in its mempool (a reorg) heals by itself: the row opens again, the pool sends the same bytes until they are settled, and that address gets no new payout until then. One calm line, no must act.
- A confirmed payout the node does not know at all is a hard mismatch. The line names it with its nonce, address and amount.
- A waiting payout behind a nonce gap is a hard mismatch. When the only row at the missing nonce is failed (for example signed for the other key era), the line gives the command that signs it again at the same nonce: `node src/pool/resign.ts --config <file> --nonce <n>`. When the ledger holds no row at all for that nonce, the recipient and amount are unknown and nothing in `src/pool` can sign it: ask for help.
- A settled block that was replaced while every row still matches is not a must act. The pool marks its final rows again from the node and writes one line with the height, the old id and the new id.

Repair, with the pool stopped and the node it will use running:

1. For each credited block the line names: `UPDATE blocks SET status = 'orphaned' WHERE block_id = '<id>'; DELETE FROM credits WHERE block_id = '<id>';`
2. For each payout the line names: `node src/pool/resend.ts --config <file> --txid <txid>`. It sends the stored bytes again and opens the row.
3. `DELETE FROM final WHERE kind IN ('block', 'payout');`
4. Start the pool. It checks again, and a must act line means a step was missed.

There is no step that marks a payout failed or deletes a payout row. When the pool paid on a dead chain (a node that was not updated, or the data folder moved), step 1 takes away the credit and the payout still stands. The miner keeps what the pool paid as an advance. The ledger carries it as a balance below zero, and that address is paid nothing until later credits bring it above the payout threshold again. Taking such a payout back by signing another transfer at the same nonce would be later work and does not exist today.

## A new ledger needs a key the chain has never seen

When `dataDir` holds no `pool.sqlite`, the pool reads the node's account for its own address before it opens or makes anything:

- If the key has a history (a nonce above 0, a waiting nonce above 0, a balance above 0, or a stored key), the start is refused with the full folder path and the words "this pool key has paid or earned before, but there is no ledger in this folder. Point dataDir at the folder with the ledger."
- A node that cannot be read is refused too.
- A key that is new to the chain needs the flag `--new-ledger` on that start. It is never read from the config file.
- To make an empty ledger for a key with a history on purpose, type both flags: `--new-ledger --new-ledger-for <the pool address>`.
- A refused start creates nothing in the folder.
- The repair tools `resign.ts`, `resend.ts` and `fill.ts` never make a ledger and refuse a ledger of another key.
- A ledger file with no row in it counts as no ledger. Only a key that is new to the chain may go on with it.

When a ledger exists, every payout row's signed bytes must name the pool's key as the sender. A ledger of another key is refused. Blocks store no miner address, so they are judged by the ledger check against the chain.

Check mode prints the case it sees after "start case:". The cases are `node-unreadable`, `key-has-history`, `history-confirmed`, `first-start-no-flag`, `first-start`, or "existing ledger".

## Failed payouts need a proof

One nonce is one debt, also for rows the launch day pool wrote. A payout row marked failed frees its amount for the miner only with a proof, in the column `proof` of `payouts`:

- `tx:<txid>`: another transfer of the pool at the same nonce is in a settled block.
- `settled-tip:<height>:<id>`: the nonce was used, and the tip block where the pool first saw that is settled.
- `wrong-era`: the transfer was signed for the other key era, and the switch is settled, so it can never be mined.
- `never-valid:<code>`: the network never allows its recipient, so no block can ever hold it. Only `fill.ts` writes this.

The column is added when a ledger is opened. On a launch day ledger every row gets null. At every ledger check, and in check mode on its copy, each failed row with no proof is judged again:

- Its own transfer is on the node: the row turns sent, the settled rule confirms it, and it is not paid again.
- Another row of the pool at that nonce is in a settled block: the row stays failed with that proof, and its amount is owed once.
- The chain has not used its nonce yet (the node's next nonce is at most the row's): the transfer was never mined. Launch day wrote such rows for a wrong-era refusal. The stored bytes are sent again, which is always safe for one nonce. The send pass marks the row sent, or failed with the proof `wrong-era` once the switch is settled, and then the amount is paid once.
- Anything else (pruned, not known, an error): the ledger does not match. It is a must act line naming the row, and nothing is sent.

Check mode lists each such row ahead, under "NOTE will be paid or marked paid". It lists each row marked orphaned whose block is on the best chain after all, with a total, under "NOTE will be credited". Both kinds of money move at the first start.

## A payout nobody can receive

Every node refuses a transfer to the network's reserve address for good, with the code `to-reserve`. It is the only recipient the rules refuse. The pool refuses it as a username, in small and in capital letters. Credits an older pool wrote for it stay in the ledger and are never signed. One line per run says "payout held back".

A ledger written before this check can hold a payout to the reserve that is already signed. Every later payout waits behind its nonce. The pool finds such a row on its first pass, sends nothing at that nonce or above it, and writes a MUST ACT line with the exact command, at most once a minute. Check mode shows it as a PROBLEM. The repair, with the pool stopped and its node running:

`node src/pool/fill.ts --config <file> --txid <txid>`

The tool judges the stored bytes again with the network's own rules and refuses any row whose recipient the network allows. It refuses to work while the ledger does not match the chain. It marks the row failed with the proof `never-valid:to-reserve`. When signed payouts wait above that nonce, it also signs a transfer of 1 paw to the pool's own address at the same nonce, for one normal payout fee. The waiting payouts then go out with the bytes they already have. Mark and fill are one write. Running the tool twice does no harm, and a run that was cut off is finished by running it again. The fee shows in the ledger as a small negative balance of the pool's own address.

## A payout the node does not take

Any other refusal can end by itself, so the row keeps its nonce and goes out again on every pass. From the third pass in a row a MUST ACT line names the row, the reason and how many payouts wait behind it, at most once a minute. Read the reason: `mempool-full` ends when the node's waiting list empties, `insufficient-balance` when the pool's wallet holds enough, `busy` ends when the node has fewer long requests to serve, `bad-nonce` means the node and the ledger disagree on what was sent.

## Damaged payout bytes

Before a waiting payout is sent, its stored bytes are checked against its txid, nonce, recipient and amount. When they do not fit, the ledger was damaged. The transfer as it was signed may still be on some node, so the pool does not fail the row, does not fill its nonce and sends nothing. It is a ledger fault with a must act line. Take the row's `hex` from a backup of the ledger. No tool here can make it again.

## A ledger that cannot be written

When the disk is full, a share cannot be counted and is answered with code 20, "the pool cannot write its books right now". That is not held against the miner. A solved block still goes to the node. If its row cannot be written, the pool keeps it in memory, tries again every 5 s, and writes one MUST ACT line with every value of the row. Free space on the disk. If the pool has to stop before that, enter the row by hand from that line with status `submitted`.

## The node must keep every block

The pool needs a node that keeps every block, as the bridge does: a pruning node cannot answer whether a transaction is on the chain, and every answer the pool needs for money rests on that. The pool reads `pruned` from the node's `/status` at start and at every ledger check. At start anything but `pruned: false` stops it with one line. A node that starts to prune under a running pool stops payouts with a must act line, and work for miners goes on.

If a node is swapped under a running pool anyway, the pool stays safe: while the nonce of an open payout is unused, the same stored bytes go out again each pass after a clean check, whatever the node says about the transaction. When the nonce is used and the node answers pruned, the row stays open, nothing goes back to a balance, and a must act line comes at most once a minute. Point the pool at a node that keeps every block and it settles the row by itself.

## A block found on work from before a node restart

A restarted node holds none of its old templates, and its list of waiting transfers is empty. The solved block itself is still good, because it names the tip and the list of transfers and not the template. So the pool keeps it, offers its own waiting payouts to the node again, and asks for up to 5 more templates, 2 s apart. The first one with the same tip, height, version and list of transfers carries the block, once.

This works when the old job held no transfers, or only payouts of the pool. A transfer of somebody else in the old job does not come back to the node by itself, and then the block is lost. A block for which the node gave no answer in all 6 tries is not kept for this either.

Every rescue ends with one log line that starts with "rescue of block at height" and says how it ended. A block the node takes this way is booked like any other. When the one try gets no answer the row stays `submitted` and the chain decides. When it is refused the row is as it was before the try.

## Credit only what the node calls settled

A block is credited, and a payout is marked confirmed, only when both hold: the count has reached `confirmations`, and the node says `settled` in its `/block` or `/tx` answer. The node calls a block settled when it is on the best chain and either under a fixed or signed checkpoint or deep enough by the node's own rule that replacing it needs twice the work. Below the switch height that is 11 confirmations or more. Until both hold the block stays pending, and the pool looks at it again on every pass. If a heavier run drops it meanwhile, it turns orphaned and nobody was credited.

Why: from the switch height on, after a long silence, blocks come many a second at a cut difficulty. Two runs of dozens of such blocks can compete, and the lighter one is dropped by plain most work. A count of 20 can be gone a second later. The reward goes by height, so each of those cheap blocks would be a full reward in the ledger.

The pool acts once, on the first answer where the count and `settled` both hold. It writes the credit, the confirmed payout, or the final row, and never undoes one because `settled` later went back to false. The ledger check is the net under that: a credited block or confirmed payout that leaves the node's best chain stops payouts with a must act line.

A node from before this field sends none. Then settled means more than 10 confirmations, as on launch day, and one line at start says the node does not serve the field.

A block of the pool that leaves the best chain turns orphaned. It is given up for good only when the node's best chain holds another block at that height and the node calls that block settled. Until then the row is looked at on every pass, because runs of cheap blocks can flip between branches for some seconds. If its id is back at its height, it turns pending again, and "is back on the best chain" is logged. A node with no block at that height yet is behind, and the row stays open. A given up row is noted in the table `final` with kind `orphan`, together with the id and height of the block that replaced it.

A given up row can still come back: a branch with twice the work, or a checkpoint that steps back, can replace that settled block. So each settle pass reads one block, the one at the height of the highest given up row. A block id fixes every block below it, so while that block holds its height every lower one does too. If it does not, the pool reads the height of every given up row, and each row whose replacing block is gone gets its `orphan` mark taken out of `final`. Its status stays orphaned, and the normal pass judges it next: pending if its own id is back, credited only once deep enough and settled. The pool logs "is looked at again" once per reopened row. No money moves by this, so it is not a MUST ACT line.

With `confirmations` under 11 the pool credits at 11, since the node calls nothing settled before that. With 11 or more nothing changes below the switch height.
