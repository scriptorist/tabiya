<h1><img src="images/tabiya-favicon-256.png" width="48" height="48" align="absmiddle" alt=""> Tabiya</h1>

**Learn chess openings your way**: set up your opening folders, drop your PGNs into them, analyze and improve your lines… and keep drilling!

Website: [tabiya.dev](https://tabiya.dev)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/screenshots/home-dark.png">
  <img src="images/screenshots/home-light.png" alt="Tabiya on the desktop: Home, with today's rings, your learning progress and your decks">
</picture>

Analyze on the desktop, drill on the go:

- **Desktop (Windows, macOS and Linux)**: analyze your decks with Stockfish, improve your lines, make your choices, ask your AI assistant questions through the MCP server, and… drill, drill, drill!
- **Android**: a companion for drilling on the go (no analysis, just spaced repetition).

## Download

Get the latest version from [Releases](https://github.com/scriptorist/tabiya/releases/latest):

| System | File |
|---|---|
| Windows | `Tabiya-…-win-x64.exe` |
| macOS (Apple silicon) | `Tabiya-…-mac-arm64.dmg` |
| macOS (Intel) | `Tabiya-…-mac-x64.dmg` |
| Linux (Debian, Ubuntu) | `Tabiya-…-linux-amd64.deb` |
| Linux (any) | `Tabiya-…-linux-x86_64.AppImage` |
| Android | `Tabiya-…-android.apk` |

The apps aren't signed by Apple or Microsoft, so the first launch needs one extra step:

- **Windows**: if SmartScreen says "Windows protected your PC", click **More info › Run anyway**.
- **macOS**: right-click Tabiya in Applications and choose **Open**, then **Open** again. If macOS still refuses, go to **System Settings › Privacy & Security** and click **Open Anyway**.
- **Linux**: make the AppImage executable (`chmod +x Tabiya-*.AppImage`), or install the `.deb` with `sudo apt install ./Tabiya-*.deb`.
- **Android**: allow your browser or file manager to install unknown apps when Android asks. To get updates too, use [Obtainium](#android-with-obtainium).

### Android with Obtainium

[Obtainium](https://github.com/ImranR98/Obtainium) installs apps straight from their GitHub releases and tells you when there is a new version.

1. Install Obtainium from its [Releases](https://github.com/ImranR98/Obtainium/releases) page.
2. In Obtainium, open **Add App**, paste `https://github.com/scriptorist/tabiya` and tap **Add**.
3. Tap **Install**, and allow Obtainium to install unknown apps when Android asks.

## First steps

1. **Download and install Tabiya** on your computer (and on your Android phone if you want to drill on the go).
2. **Choose your folder.** Put your PGN files in one folder with two directories (White and Black), each one containing a subfolder for each opening, which will become a deck.
3. **Get Stockfish.** Tabiya doesn't include an engine: download it and choose it in **Settings › Analysis** (see [Getting Stockfish](#getting-stockfish)).
4. **Analyze your decks** (desktop only). Open **Analysis › Analyze all…** and choose what to bookmark: better moves, bad lines, short lines, long lines…

   <picture>
     <source media="(prefers-color-scheme: dark)" srcset="images/screenshots/analyze-dark.png">
     <img src="images/screenshots/analyze-light.png" width="560" alt="The Analyze all decks window: which moves and lines become bookmarks">
   </picture>

5. **Review your bookmarks.** Lock the moves you want to keep, add side lines, extend or shorten your lines, etc. Tabiya writes your choices to your PGN files.
6. **Drill.** You can practice on the computer and, if you install the Android app, also on the go (you'll need to sync your folder to your phone).
7. **Check your progress.** The rings on the home page show your daily practice, while the **Learning** page shows your all-time progress.

   <picture>
     <source media="(prefers-color-scheme: dark)" srcset="images/screenshots/learning-dark.png">
     <img src="images/screenshots/learning-light.png" width="700" alt="The Learning page: moves mastered, learned and seen, the reviews coming up, and each deck">
   </picture>

## How it works

**Make a folder for your repertoire.** One folder for White, one for Black, and one folder per opening inside them:

```
Repertoire
├── White
│   ├── Sicilian
│   │   ├── Open.pgn
│   │   └── Closed.pgn
│   └── Italian
│       └── Giuoco Piano.pgn
└── Black
    └── Caro-Kann
        └── Advance.pgn
```

Each opening folder becomes a **deck**. Put as many PGN files in it as you like, use subfolders, or keep one big file: Tabiya builds the move tree from all of them. A deck can be a whole opening or a single variation. You decide.

**Point Tabiya at the folder.** There is nothing to import: the files stay where they are, and you can keep editing them in your preferred PGN application or text editor, and Tabiya picks up the changes.

**Drill.** Tabiya shows each position where it's your move and asks for the move from your repertoire. Moves you know come back less often, and the ones you miss come back sooner. Watch every move go from *seen* to *learned* to *mastered*.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/screenshots/drill-dark.png">
  <img src="images/screenshots/drill-light.png" alt="The drill after your move, with Stockfish's evaluations">
</picture>

On the phone:

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="images/screenshots/android-home-dark.png">
    <img src="images/screenshots/android-home-light.png" width="260" alt="Tabiya on Android: Home, with today's rings and your learning progress">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="images/screenshots/android-drill-dark.png">
    <img src="images/screenshots/android-drill-light.png" width="260" alt="The drill on Android: White to move, play your line">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="images/screenshots/android-answer-dark.png">
    <img src="images/screenshots/android-answer-light.png" width="260" alt="The drill on Android after your move">
  </picture>
</p>

## Analyze your decks

On the desktop, **Analyze decks** runs Stockfish over a whole opening and bookmarks what deserves a second look:

- **Better moves:** Stockfish prefers another move to yours.
- **Bad lines:** a line where you end up worse.
- **Two moves:** the same position has two answers in your files.
- **Short lines** and **long lines**, **side lines** you haven't marked yet, **PGN errors**, and more.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/screenshots/analysis-dark.png">
  <img src="images/screenshots/analysis-light.png" alt="Analysis: Stockfish over a whole deck">
</picture>

## Bookmarks

Every finding becomes a **bookmark**: one card per position, grouped by deck. Open it and pick what to do: keep your move, take Stockfish's, add a side line, or end the line there. Every choice is written to your PGN file and **locks** the move, so later runs don't bookmark it again, unless a deeper search shows it's clearly worse than Stockfish's move (by half a pawn, by default).

You can also bookmark any position yourself while drilling or exploring, to come back to it later.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/screenshots/bookmarks-dark.png">
  <img src="images/screenshots/bookmarks-light.png" alt="Bookmarks: one card per position to look at again">
</picture>

## Light/dark theme

Tabiya comes in light and dark: Settings › Theme (Dark, Light or System).

## What Tabiya writes to your files

- **In your PGN files:** only what you choose on screen. Your edits, and short markers in comments such as `{ [%tab ok] }` (a locked move) or `{ [%tab side] }` (a side line). Other PGN tools ignore them.
- **Beside your PGN files:** small hidden files with your progress for each opening.
- **In a hidden `.tabiya` folder:** your settings and bookmarks.

Everything is plain text in your folder. Uninstall Tabiya and nothing of yours is lost.

## Use it with an AI assistant (MCP)

The desktop app includes an MCP server, so an AI assistant (Claude, a local model, or any app that speaks the Model Context Protocol) can work on your repertoire.

1. In Tabiya, open **Settings › This computer › MCP server** and choose **Enable (read only)** or **Enable (read/write)**.
2. Add a server to your MCP client with the three values Tabiya shows there: the name `tabiya`, a command, and its arguments. Tabiya also shows a ready-made JSON block for clients set up with a file.
3. Restart the client.

## Getting Stockfish

Tabiya doesn't include an engine. Download Stockfish for your computer from [stockfishchess.org](https://stockfishchess.org/download/) (one file, no installer), then choose that file in **Settings › Analysis**.

## Syncing your folder

Tabiya doesn't sync anything itself. To use it on more than one device, use your preferred syncing provider (e.g., Syncthing, Dropbox, Google Drive, Nextcloud).

## Back up your folder

Tabiya checks every change before it writes to your files, but things can still go wrong. Always remember to keep backups of your repertoire folder.

## Build from source

The desktop app needs Node.js 22 or later:

```bash
cd desktop
./setup.sh
./run.sh
```

The Android app needs Node.js 22, JDK 21 and the Android SDK:

```bash
cd android
npm install
npm run build
npx cap sync android
cd android
./gradlew assembleDebug
```

## Credits

Tabiya is built on other people's work:

- [Chessground](https://github.com/lichess-org/chessground), the board from Lichess, with Colin M.L. Burnett's chess pieces
- [chess.js](https://github.com/jhlywa/chess.js), the rules of chess
- [pgn-parser](https://github.com/mliebelt/pgn-parser), which reads the PGN files
- [ts-fsrs](https://github.com/open-spaced-repetition/ts-fsrs), the spaced-repetition scheduler
- [idb](https://github.com/jakearchibald/idb), [CodeMirror](https://codemirror.net), [Capacitor](https://capacitorjs.com) and [Electron](https://www.electronjs.org)

Their licenses, and those of everything else in the apps, are in [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt) and in the app, under **Settings › Open-source licenses**.

## License

GPL-3.0-or-later. See [LICENSE](LICENSE).
