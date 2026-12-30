<h1><img src="images/tabiya-favicon-256.png" width="48" height="48" align="absmiddle" alt=""> Tabiya</h1>

**Learn chess openings your way**

Tabiya turns your folder of PGN files into a chess opening trainer. Analyze and improve your lines on the computer, and drill them anywhere.

Available for Windows, macOS, Linux and Android: [download it here](#download), or visit [tabiya.dev](https://tabiya.dev).

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="images/screenshots/home-dark.png">
    <img src="images/screenshots/home-light.png" alt="Home: today's rings, your learning progress and your decks">
  </picture>
</p>

## Features

- **Free and open source.** No ads, no subscriptions and no account.
- **Private.** Tabiya works on your computer, with your own PGN files. Your repertoire and your progress stay in your folder.
- **Better moves, better memory.** Find better moves with Stockfish, and learn your lines with spaced repetition: the moves you miss come back sooner.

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

1. **Download and install Tabiya** on your computer (and on your Android phone if you want to drill on the go). See [Download](#download).

2. **Choose your folder.** Put your PGN files in one folder with two directories (White and Black), each one containing a subfolder for each opening, which will become a deck:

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

   A deck can have one PGN file or many, in subfolders too. There is nothing to import: the files stay where they are, you can keep editing them in any other application, and Tabiya picks up the changes.

   <p>
     <picture>
       <source media="(prefers-color-scheme: dark)" srcset="images/screenshots/welcome-dark.png">
       <img src="images/screenshots/welcome-light.png" width="700" alt="The first time you open Tabiya: how to lay out your folder, and the button to choose it">
     </picture>
   </p>

3. **Get Stockfish.** Tabiya doesn't include an engine: [download Stockfish](https://stockfishchess.org/download/) (one file, no installer) and choose it in **Settings › Analysis**.

   <p>
     <picture>
       <source media="(prefers-color-scheme: dark)" srcset="images/screenshots/engine-dark.png">
       <img src="images/screenshots/engine-light.png" width="700" alt="Settings › Analysis: choose Stockfish and how deep it searches">
     </picture>
   </p>

4. **Analyze your decks** (desktop only). Open **Analysis › Analyze all** and choose what to bookmark:

   - **Better moves:** Stockfish prefers another move to yours.
   - **Bad lines:** a line where you end up worse.
   - **Two moves:** the same position has two answers in your files.
   - **Short lines** and **long lines**, **side lines** you haven't marked yet, **PGN errors**, and more.

   <p>
     <picture>
       <source media="(prefers-color-scheme: dark)" srcset="images/screenshots/analyze-dark.png">
       <img src="images/screenshots/analyze-light.png" width="560" alt="Analyze all decks: choose which moves and lines become bookmarks">
     </picture>
   </p>

5. **Review your bookmarks.** Lock the moves you want to keep, add side lines, extend or shorten your lines, etc. Tabiya writes your choices to your PGN files. A locked move isn't bookmarked again, unless a deeper search shows it's clearly worse than Stockfish's move (by half a pawn, by default).

   You can also bookmark any position yourself while drilling or exploring, to come back to it later.

   <p>
     <picture>
       <source media="(prefers-color-scheme: dark)" srcset="images/screenshots/bookmarks-dark.png">
       <img src="images/screenshots/bookmarks-light.png" width="49%" alt="Bookmarks: one card for each position to look at again">
     </picture>
     <picture>
       <source media="(prefers-color-scheme: dark)" srcset="images/screenshots/bookmark-dark.png">
       <img src="images/screenshots/bookmark-light.png" width="49%" alt="A Better move bookmark: your move, Stockfish's move and the choices">
     </picture>
   </p>

6. **Drill** on the computer, and on the go with your Android phone. Tabiya shows each position where it's your move and asks for the move from your repertoire.

   <p>
     <picture>
       <source media="(prefers-color-scheme: dark)" srcset="images/screenshots/drill-dark.png">
       <img src="images/screenshots/drill-light.png" width="700" alt="The drill on the computer: after the right move, with Stockfish's evaluation">
     </picture>
   </p>

   <p>
     <picture>
       <source media="(prefers-color-scheme: dark)" srcset="images/screenshots/android-home-dark.png">
       <img src="images/screenshots/android-home-light.png" width="220" alt="Tabiya on Android: Home, with today's rings and your learning progress">
     </picture>
     <picture>
       <source media="(prefers-color-scheme: dark)" srcset="images/screenshots/android-drill-dark.png">
       <img src="images/screenshots/android-drill-light.png" width="220" alt="The drill on the phone: White to move">
     </picture>
     <picture>
       <source media="(prefers-color-scheme: dark)" srcset="images/screenshots/android-answer-dark.png">
       <img src="images/screenshots/android-answer-light.png" width="220" alt="The drill on the phone, after your move">
     </picture>
   </p>

7. **Check your progress.** The rings on the home page show your daily practice, while the **Learning** page shows your all-time progress: every move goes from *seen* to *learned* to *mastered*.

   <p>
     <picture>
       <source media="(prefers-color-scheme: dark)" srcset="images/screenshots/today-dark.png">
       <img src="images/screenshots/today-light.png" width="700" alt="Today's rings on the home page: your daily goal, your accuracy and your new moves">
     </picture>
   </p>

   <p>
     <picture>
       <source media="(prefers-color-scheme: dark)" srcset="images/screenshots/learning-dark.png">
       <img src="images/screenshots/learning-light.png" width="700" alt="Learning: moves mastered, learned and seen, and the reviews coming up">
     </picture>
   </p>

## Use it with an AI assistant (MCP)

The desktop app includes an MCP server, so you can connect Tabiya to your preferred AI provider and ask about your repertoire. It's off until you turn it on.

1. In Tabiya, open **Settings › This computer › MCP server** and choose **Enable (read only)** or **Enable (read/write)**.
2. Add a server to your MCP client with the three values Tabiya shows there: the name `tabiya`, a command, and its arguments. Tabiya also shows a ready-made JSON block for clients set up with a file.
3. Restart the client.

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="images/screenshots/mcp-dark.png">
    <img src="images/screenshots/mcp-light.png" width="700" alt="Settings › This computer: turn on the MCP server and copy its values to your AI assistant">
  </picture>
</p>

## Sync your folder

To use Tabiya on more than one device, sync the folder with Syncthing, Dropbox, Google Drive, Nextcloud…

## Keep backups

Tabiya checks every change before it writes to your files, but things can still go wrong. Keep backups of your repertoire folder.

## Light/dark theme

Tabiya comes in light and dark: Settings › Theme (Dark, Light or System).

## What Tabiya writes to your files

Everything Tabiya saves about your repertoire is plain text, inside your repertoire folder. If you uninstall Tabiya, it all stays there.

### In your PGN files

Tabiya changes a PGN file only when you edit it, make a decision about a move or a line, or run an analysis (or when an AI assistant does it, if you gave it read/write access). Answering cards in a drill never changes your PGN files.

It keeps the encoding of each file (UTF-8 or Windows-1252), unless you choose to convert them to UTF-8.

Besides your moves and comments, it writes four codes, always inside a comment, right after the move they refer to:

| Code | Meaning |
|---|---|
| `[%tab ok]` | You locked this move. If it had been analyzed, the evaluation, the depth and the engine are added: `[%tab ok +0.30/30 SF19]`. |
| `[%tab side]` | This move starts a side line, drilled beside your main move. |
| `[%tab end]` | The line ends here on purpose, so it isn't bookmarked as a short line. |
| `[%tab e …]` | Stockfish's evaluation of your move, written by the analysis. |

The evaluation code comes in two forms:

- `[%tab e +0.30/30 SF19 = Nf3 +0.25]`: Stockfish 19, at depth 30, gives your move +0.30. The `=` means that it's also Stockfish's first choice; the second is Nf3, with +0.25.
- `[%tab e +0.30/30 SF19 Nf3 +0.45]`: Stockfish prefers Nf3, with +0.45.

The numbers are always from White's point of view. The codes are normal PGN comments, so other chess programs can open the files, although some may show the codes as text.

### Tabiya's own files

Their names start with a dot, or they are in a folder that does. macOS and Linux hide them; Windows doesn't.

| File | What it holds |
|---|---|
| `White/Sicilian/.w-Sicilian.json` | Your progress in that deck: the schedule of each position and your daily totals. There is one in each opening folder (`.b-….json` for Black). |
| `.tabiya/settings.json` | Your settings. |
| `.tabiya/bookmarks.json` | Your bookmarks. |
| `.tabiya/bookmarks.md` | The same bookmarks as a list you can read. |
| `.tabiya/training-sets.json` | Your custom training sets. |
| `.tabiya/analysis/*.pgn` | The saved analysis of your bookmarks, one file for each. |
| `.tabiya/damaged/*.json` | A copy of any progress file that Tabiya couldn't read. |
| `.tabiya/trash.json` | The list of what is in `.trash`. |
| `.trash/2026-12-30/…` | Files that Tabiya removed, by date. They are deleted after 30 days; you can change this in the settings. |

While it saves a PGN file, Tabiya also creates a temporary copy beside it (`Open.pgn.tmp`), checks it, and then replaces the original with it.

Outside your folder, the app keeps only its own data on each device: a copy of your decks and progress to start faster, and settings such as where Stockfish is.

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
