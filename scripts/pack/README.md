# The wallet as a Windows desktop app

This folder makes `dist/LMEOW-Wallet-win-x64.exe`. A person can download that one file and double click it. It needs no Node on their computer. It shows the LMEOW cat as its icon, opens no black window, and sets itself up on the first start.

Run it from the project folder on Windows:

    node scripts/pack/pack.ts

It writes the program and `dist/SHA256SUMS.txt`. It downloads nothing. It uses the node.exe that runs it, esbuild from node_modules and Windows PowerShell.

## What the script does

1. esbuild packs `src/wallet/main.ts` and everything it imports into one CommonJS file.
2. `node --experimental-sea-config` turns that file and the page files into a blob. The page files are the files in `src/wallet/ui`, the skin files in `src/skin` and `build.json` from this folder.
3. The script copies node.exe.
4. It cuts the Node project's signature off the copy and clears the signature's entry in the file header. Any change to a signed file breaks the signature. It stops if the signature is not at the end of the file where it belongs.
5. It takes Node's icon and version text out and puts the wallet's in: the cat from `scripts/pack/lmeow-cat.png` in eight sizes, and the name LMEOW Wallet (`icon.ts`, `brand` in `pack.ts`).
6. It puts the blob into the copy as a Windows resource named `NODE_SEA_BLOB` of type RCDATA, with the Win32 calls `BeginUpdateResource`, `UpdateResource` and `EndUpdateResource`. This is what postject does on Windows.
7. It turns on the fuse. The text `NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2:0` must be in the file exactly once, and its last character becomes `1`.
8. It marks the file as a window program, so Windows opens no black console window for it.
9. It writes a correct header checksum, runs the result with `--help` and moves it into `dist`.

The blob is built with `execArgvExtension` set to `none`. Then the packed program ignores `NODE_OPTIONS`, so nobody can load other code into it that way.

## What the program does

With no command, as after a double click, it starts the wallet page on `http://127.0.0.1:9339` and shows it in a window of its own. The window is drawn by Edge, Chrome or Brave, whichever is on the computer, with `--app` and a browser profile of its own in the data folder under `window` (`src/wallet/appwindow.ts`). That profile has no extensions and is told never to save passwords. With none of those browsers, or when the window does not come up within 20 seconds, the default browser shows the page.

The first start on Windows also copies the program to `%LOCALAPPDATA%\Programs\LMEOW Wallet\LMEOW Wallet.exe` and makes a shortcut named LMEOW Wallet on the desktop and in the Start menu (`src/wallet/install.ts`). The copy is written as a new file, so it does not carry the mark Windows puts on downloads. A newer download that is started later replaces the copy and leaves the shortcuts alone. The new file is written beside the old one and then takes its name in one step. While Windows refuses that because the old program runs, the old copy stays whole and the wallet tries again every two seconds. The copy is marked read only, because the first wallets would otherwise put themselves back when their old download is opened again. `build.json` beside the copy notes its build number, so an older download never replaces a newer copy. `LMEOW_WALLET_INSTALL_DIR` and `LMEOW_WALLET_SHORTCUT_DIR` name other folders, which the tests use.

The wallet page holds one request open while it is shown (`/api/alive`). When the last page is gone for four seconds, the program ends. So closing the window stops the wallet.

Because the file is a window program, it prints nothing into a terminal it is started from. Commands such as `balance` still work when their output goes into a pipe or a file. The commands that ask for a password need the source version, `node src/wallet/main.ts`.

Its files live in the person's own data folder:

- Windows: `%APPDATA%\LMEOW`
- Mac: `~/Library/Application Support/LMEOW`
- Linux: `$XDG_CONFIG_HOME/lmeow`, else `~/.config/lmeow`

`LMEOW_WALLET_HOME` names another folder. `--wallet <file>` names another wallet file.

The network and node come from `build.json` here. A `settings.json` in the data folder may hold `network` and `node` to change them. The flags `--network` and `--node` win over both.

The page's address carries the session key, so it is never put on a command line. The program writes a small page into the data folder that sends the browser on, and opens that file. The file is removed when the wallet page first asks with the right key, and after one minute at the latest. `--no-open` opens nothing and prints the address instead.

If the wallet already runs, a second start asks it to show its window again (`POST /reopen`, which only another program on the computer may send, never a web page) and ends. That holds when the running wallet has the same build or a newer one. If something else holds the port, the start says so in a small window.

## Builds and updates

`build` in `build.json` is the number of this build. Raise it by one for every wallet that is published. The wallet page shows it at the bottom, and Windows shows it as the last part of the file version. Wallets from before 2026-12-25 have no number and count as older than every number.

A start that finds an older wallet on the port takes its place (`takeOver` in `src/wallet/desktop.ts`). It reads the build from `GET /build`. A wallet with a number is asked to end with `POST /quit`. It says no while it signs or saves something. A wallet without a number cannot be asked, so a window asks the person to close it, and the new wallet opens in that window when the port is free. The wallet file is not touched by any of this.

The update notice reads `https://download.lmeow.org/latest-windows.txt` at the start and every 12 hours (`src/wallet/update.ts`). The file holds one number and a line end, such as `3`. When the number is higher than the wallet's own, the page shows one line with a button that opens the download page in the person's browser. Anything else in the file, or no file, means no notice. Put the new number there only after the new program can be downloaded.

## Tests

    node --test scripts/pack/pe.test.ts scripts/pack/icon.test.ts src/wallet/desktop.test.ts src/wallet/appwindow.test.ts src/wallet/install.test.ts

The test that packs the program and runs it writes about 93 MB, so it runs only when asked:

    LMEOW_PACK_TEST=1 node --test scripts/pack/pack.test.ts

## Mac and Linux

They are not built yet. They need a Node program for that system and a way to put the blob into it.
