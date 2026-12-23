# The wallet

The wallet runs on your own computer. Your key never leaves it.

## On Windows: the desktop app

Download it from [lmeow.org/docs/wallet](https://lmeow.org/docs/wallet). That page shows the file's SHA-256 fingerprint so you can check your download.

- Double click the file. The wallet opens in its own window.
- The first start puts a shortcut named LMEOW Wallet on your desktop and in the Start menu.
- Closing the window stops the wallet.
- The file is not signed yet, so Windows shows a warning the first time.

## On any system: from source

You need [Node.js](https://nodejs.org) 24 or newer.

```
git clone https://github.com/legendarymath/lmeow.git
cd lmeow
npm ci
```

Make a wallet. The program shows 24 words once. Write them on paper.

```
node src/wallet/main.ts new --network main --wallet my-wallet.json
```

Open the wallet page in your browser:

```
node src/wallet/main.ts ui --network main --wallet my-wallet.json --node https://node.lmeow.org
```

Or stay on the command line:

```
node src/wallet/main.ts address --network main --wallet my-wallet.json
node src/wallet/main.ts balance --network main --wallet my-wallet.json --node https://node.lmeow.org
node src/wallet/main.ts send <address> <amount> --network main --wallet my-wallet.json --node https://node.lmeow.org
node src/wallet/main.ts history --network main --wallet my-wallet.json --node https://node.lmeow.org
```

`--node` can point at your own node instead, see [Run a node](RUN_A_NODE.md). Before it signs a send, the wallet asks the node for its first block and refuses a node that reports another chain.

## Keep it safe

- **The 24 words are the wallet.** With them you can rebuild it on any computer with the `restore` command. Without them and without the wallet file, nobody can get the coins back.
- **Nobody from LMEOW will ever ask for your words or your password.** Anyone who asks is a thief.
- The password protects the wallet file on this computer only. The 24 words still work without it, so the paper matters more.
- A sent transfer cannot be taken back. The wallet shows the address, the amount and the fee before it sends.
- The wallet page answers only on your own computer, and it needs a key that changes every time the wallet starts.

## What is inside

- Both of your keys come from the 24 words: the everyday key and the backup key. [How LMEOW works](HOW_IT_WORKS.md) explains why there are two.
- A new wallet mixes several draws of randomness from the operating system. With `new --dice` you can add dice rolls or random typing of your own on top.
- The wallet file holds the words, encrypted with your password. The password needs 12 characters or more, and at least 6 different ones.

## Build the Windows app yourself

The download on the site is built from this code by [`scripts/pack`](../scripts/pack). On Windows:

```
npm run pack-wallet
```

The result lands in `dist/`. [`scripts/pack/README.md`](../scripts/pack/README.md) explains each step.
