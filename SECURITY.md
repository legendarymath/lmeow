# Security

LMEOW holds real value for real people. If you find a way to steal coins, make coins, stop the chain, rewrite history or take over a wallet, please tell us before you tell anyone else.

## How to report

Use GitHub's private report form. On this repository open the **Security** tab and choose **Report a vulnerability**. Only the maintainers can read what you send there.

Please do not open a public issue for a security hole, and do not post it in the Telegram group.

## What helps us

- What you found, in a few sentences.
- The steps to see it happen. A test or a short script is best.
- Which program it touches: node, wallet, miner, pool, explorer or signer.
- What an attacker would gain.

## What to expect

- We read every report.
- We tell you when we have confirmed it and when a fix is out.
- We name you in the fix if you want that.

## Please do not

- Try an attack on the main network or on other people's wallets, nodes or pools. The command `npm run localnet` gives you a whole network of your own to break.
- Flood the public node, the pool or the site.

## Things that are not holes

- The checkpoint key and what it can do during the first 259,200 blocks. That is a published rule. [How LMEOW works](docs/HOW_IT_WORKS.md) explains it.
- The Windows wallet file is not signed yet, so Windows warns on first start.

## One more thing

Nobody from LMEOW will ever ask for your 24 words, your password or your wallet file. Not in a report, not on Telegram, not anywhere.
