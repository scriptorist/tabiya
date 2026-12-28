// The MCP tools Tabiya offers an AI assistant — names, descriptions and input schemas.
//
// ONE list, read by both halves: the stdio launcher (mcp-shim.js) answers `tools/list`
// from it without having to wake the app, and the app's own dispatcher
// (app/desktop/mcp.js) refuses any name that is not on it.
//
// ⚠️ The descriptions are written for the MODEL, not for the user: they are the only manual
// an assistant gets, so each says what comes back and which argument names a deck.
//
// Read AND write, deliberately: a read-only server would be of little use. The write
// tools go through the app's own write path (applyPgnEdits: re-parse of every touched
// file, all-or-nothing rollback, undo).

const DECK = {
  type: 'string',
  description: 'A deck: its id from list_decks (e.g. "French-b"), or its opening name ' +
               'plus color ("French black", "French w"). A bare name works when only ' +
               'one deck has it.'
};

// MCP's standard marker for a tool that changes nothing. See isWrite() below.
const READ = { readOnlyHint: true };
const WRITE = { readOnlyHint: false };

// The position a write acts on: a FEN, or SAN moves from the start. Where a tool needs the
// position BEFORE a move, this is that position.
const POSITION = {
  fen: { type: 'string', description: 'The position (move counters ignored).' },
  moves: { type: 'string', description: 'Instead of a FEN: SAN moves from the start.' }
};

const TOOLS = [
  {
    name: 'list_decks',
    annotations: READ,
    description: 'Every deck in the repertoire, with its color, files, number of ' +
      'drilled positions and lines, and learning figures (mastered, learned, seen, new, due ' +
      'today, 30-day accuracy). Start here: the ids it returns name decks everywhere else. ' +
      '"archived": true = a deck the user put away (archive_deck): not trained, not counted.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'get_deck',
    annotations: READ,
    description: 'The PGN text of a deck\'s files, exactly as stored — moves, variations, ' +
      'comments and Tabiya\'s [%tab …] markers ([%tab ok …] = a locked move, [%tab e …] = a recorded engine eval, ' +
      '[%tab stub] = a short line, left to continue). Pass `file` to get just one file; large ' +
      'decks are easier to read one file at a time.',
    inputSchema: {
      type: 'object',
      properties: {
        deck: DECK,
        file: { type: 'string', description: 'Optional: one file\'s path or name, as listed.' }
      },
      required: ['deck'],
      additionalProperties: false
    }
  },
  {
    name: 'find_position',
    annotations: READ,
    description: 'Where a position occurs across the whole repertoire, transpositions ' +
      'included. Give a FEN, or moves from the start position in SAN ("1.e4 e6 2.d4 d5"). ' +
      'For each deck that reaches it: the moves the repertoire plays or meets there, the ' +
      'files they come from, and the shortest move order that gets there. Positions that ' +
      'only occur inside a variation at the user\'s own move (a reference line, which ' +
      'Tabiya does not drill) are listed apart, under `referenceLines`.',
    inputSchema: {
      type: 'object',
      properties: {
        fen: { type: 'string', description: 'A FEN. Move counters are ignored.' },
        moves: { type: 'string', description: 'SAN moves from the start, with or without numbers.' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'learning_state',
    annotations: READ,
    description: 'How well the user knows their moves: one entry per drilled position ' +
      '(where it is the user\'s turn) with the expected move(s), its files, and its ' +
      'spaced-repetition record — state (new / seen / learned / mastered), times reviewed, times ' +
      'forgotten ("lapses"), next due date. `filter` picks: "missed" (most-forgotten ' +
      'first), "due" (due now), "new" (never drilled), "all". Without `deck`, archived decks are left out.',
    inputSchema: {
      type: 'object',
      properties: {
        deck: { ...DECK, description: DECK.description + ' Omit for every deck.' },
        filter: { type: 'string', enum: ['missed', 'due', 'new', 'all'], default: 'missed' },
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 50 }
      },
      additionalProperties: false
    }
  },
  {
    name: 'list_bookmarks',
    annotations: READ,
    description: 'Positions the user bookmarked to fix later — flagged while drilling, or ' +
      'raised by engine analysis (a better move, or a line that goes badly), or raised by ' +
      'Tabiya itself where the files record two replies at one position (kind "conflict"). Each has the ' +
      'deck, the position, the user\'s move, the suggested move when there is one, the ' +
      'evaluation gap, and every file and move order that reaches it.',
    inputSchema: {
      type: 'object',
      properties: { deck: { ...DECK, description: DECK.description + ' Omit for all.' } },
      additionalProperties: false
    }
  },
  {
    name: 'evaluate',
    annotations: READ,
    description: 'Evaluate a position with the Stockfish configured in Tabiya (read-only: ' +
      'nothing is written anywhere). Returns the top moves with scores from White\'s point ' +
      'of view and the depth reached. A deep search can take tens of seconds.',
    inputSchema: {
      type: 'object',
      properties: {
        fen: { type: 'string' },
        moves: { type: 'string', description: 'Instead of a FEN: SAN moves from the start.' },
        depth: { type: 'integer', minimum: 8, maximum: 30, description: 'Default: the depth set in Tabiya.' },
        lines: { type: 'integer', minimum: 1, maximum: 5, default: 3, description: 'How many top moves.' }
      },
      additionalProperties: false
    }
  },
  // ------------------------------------------------------------ the write tools
  // ⚠️ NO `READ` annotation on any of these — that is what makes them writes (see isWrite).
  // Every one goes through the app's own write path: the files are written, read back and
  // verified, and rolled back all-or-nothing if anything breaks; undo_last takes the last
  // change back. Each reports the files it touched.
  {
    name: 'set_comment',
    annotations: WRITE,
    description: 'Add, change or delete the comment on a move, in every file of the deck ' +
      'where that move is played from that position. To add, give `comment`. To change, ' +
      'give `old_comment` (the existing prose exactly as get_deck shows it, without ' +
      '[%tab …] markers, which are always kept) and the new `comment`. To delete, give ' +
      '`old_comment` and an empty `comment`. Braces are not allowed in a comment.',
    inputSchema: {
      type: 'object',
      properties: {
        deck: DECK, ...POSITION,
        move: { type: 'string', description: 'SAN of the move the comment belongs to, played from the position.' },
        comment: { type: 'string' },
        old_comment: { type: 'string' }
      },
      required: ['deck', 'move', 'comment'],
      additionalProperties: false
    }
  },
  {
    name: 'lock_move',
    annotations: WRITE,
    description: 'Lock the user\'s own move at a position where it is their turn (Tabiya\'s ' +
      '🔒 Lock): writes a [%tab ok …] marker on it at every place in the deck, with the eval ' +
      'and depth the files already hold for it (no search), so every other move there is ' +
      'grayed out in the drill. `move` is needed only when the files hold two moves there.',
    inputSchema: {
      type: 'object',
      properties: {
        deck: DECK, ...POSITION,
        move: { type: 'string', description: 'SAN of the user\'s move to lock (optional).' }
      },
      required: ['deck'],
      additionalProperties: false
    }
  },
  {
    name: 'extend_line',
    annotations: WRITE,
    description: 'Continue a short line: after `move` (played from the position, and ' +
      'with nothing after it in its branch — a stub), write `continuation` and take the ' +
      '[%tab stub] marker down. Only stubs are extended; a line that already continues is ' +
      'left alone. Every move is checked for legality first.',
    inputSchema: {
      type: 'object',
      properties: {
        deck: DECK, ...POSITION,
        move: { type: 'string', description: 'SAN of the last move of the stub.' },
        continuation: { type: 'string', description: 'SAN moves that follow it, e.g. "Nf6 Bd3 O-O".' }
      },
      required: ['deck', 'move', 'continuation'],
      additionalProperties: false
    }
  },
  {
    name: 'add_line',
    annotations: WRITE,
    description: 'Add moves to the repertoire at ANY position: `line` (SAN moves) played ' +
      'from the position (FEN or `moves` from the start; neither = the start position). ' +
      'Moves the file already has are followed; the rest is written as a variation beside ' +
      'the move the file plays where the new line leaves it, or as the continuation where ' +
      'the file\'s line ends there. Written into ONE file: give `file` when several files ' +
      'reach the position (the error lists them); otherwise Tabiya picks the file that ' +
      'already holds most of the line. Where it is the USER\'s move and the repertoire ' +
      'already plays another move there, it is refused unless `side` is true: then the new ' +
      'move is written as a SIDE LINE ([%tab side]), drilled beside the main move. To change ' +
      'the main move use replace_move. Every move is checked for legality.',
    inputSchema: {
      type: 'object',
      properties: {
        deck: DECK, ...POSITION,
        line: { type: 'string', description: 'SAN moves from the position, e.g. "Bb6 Nd2 c5" (numbers allowed).' },
        file: { type: 'string', description: 'Optional: the file to write into (path or name, as get_deck lists them).' },
        side: { type: 'boolean', description: 'Allow a second move at the user\'s turn, marked as a side line.' }
      },
      required: ['deck', 'line'],
      additionalProperties: false
    }
  },
  {
    name: 'delete_move',
    annotations: { ...WRITE, destructiveHint: true },
    description: 'Delete a move and everything after it (Tabiya\'s Trim → Delete), at every ' +
      'place in the deck where it is played from the position: a variation goes whole with ' +
      'its parentheses; a main-line move goes to the end of its line. A main-line move with ' +
      'alternatives written after it is left alone unless `promote` names the one that ' +
      'becomes the main line there (the error lists them). A file left ' +
      'with nothing the deck\'s other files do not already have is moved to Tabiya\'s ' +
      '.trash. Moves AND comments are discarded — show the user what goes (get_deck) ' +
      'first. Undo with undo_last.',
    inputSchema: {
      type: 'object',
      properties: { deck: DECK, ...POSITION,
        move: { type: 'string', description: 'SAN of the move to delete, played from the position.' },
        promote: { type: 'string', description: 'Optional: where `move` is the main line with alternatives ' +
          'written after it, the alternative (SAN) that becomes the main line.' } },
      required: ['deck', 'move'],
      additionalProperties: false
    }
  },
  {
    name: 'cut_after',
    annotations: { ...WRITE, destructiveHint: true },
    description: 'End a line on a move (Tabiya\'s Trim → Cut): everything after `move` in ' +
      'its line goes, at every place in the deck; the move, its own comments and the variations ' +
      'written beside it stay, and it ' +
      'gets the [%tab end] marker (the line ends there on purpose; a deck run\'s Short lines ' +
      'never bookmarks it) unless `end` is false. Moves and comments after it are discarded. ' +
      'Undo with undo_last.',
    inputSchema: {
      type: 'object',
      properties: { deck: DECK, ...POSITION,
        move: { type: 'string', description: 'SAN of the move the line should end on.' },
        end: { type: 'boolean', description: 'Optional, default true: mark the move [%tab end].' } },
      required: ['deck', 'move'],
      additionalProperties: false
    }
  },
  {
    name: 'replace_move',
    annotations: { ...WRITE, destructiveHint: true },
    description: 'Replace `move` with `new_move` at every place in the deck where it is ' +
      'played from the position. The old move\'s continuation — its moves AND comments — ' +
      'is discarded (the result says how many moves). Then: `continuation` (SAN moves after ' +
      'new_move) is written in; without it, when a file already plays new_move there its ' +
      'continuation is copied (this is how "your files disagree" is settled); otherwise the ' +
      'line ends in a stub to extend. new_move is locked (the user\'s decision), and any locks ' +
      'in a copied continuation come with it. Show the user what will be lost first. Undo with undo_last.',
    inputSchema: {
      type: 'object',
      properties: { deck: DECK, ...POSITION,
        move: { type: 'string', description: 'SAN of the move being replaced.' },
        new_move: { type: 'string', description: 'SAN of the move that replaces it.' },
        continuation: { type: 'string', description: 'Optional: SAN moves after new_move.' } },
      required: ['deck', 'move', 'new_move'],
      additionalProperties: false
    }
  },
  {
    name: 'promote_variation',
    annotations: WRITE,
    description: 'Make the variation that starts with `move` (played from the position) the ' +
      'main line there, at every place in the deck where it is written as an alternative. ' +
      'The move it replaces, with its whole line, becomes the first variation; nothing is ' +
      'deleted. ⚠️ At the user\'s own move this changes which move the repertoire plays — ' +
      'Tabiya drills main-line moves at the user\'s turn and skips variations there.',
    inputSchema: {
      type: 'object',
      properties: { deck: DECK, ...POSITION,
        move: { type: 'string', description: 'SAN of the first move of the variation to promote.' } },
      required: ['deck', 'move'],
      additionalProperties: false
    }
  },
  {
    name: 'clear_stub',
    annotations: WRITE,
    description: 'Take the [%tab stub] marker ("short line") off `move` at every place in ' +
      'the deck, without adding moves — for a line the user considers finished.',
    inputSchema: {
      type: 'object',
      properties: { deck: DECK, ...POSITION, move: { type: 'string' } },
      required: ['deck', 'move'],
      additionalProperties: false
    }
  },
  {
    name: 'end_line',
    annotations: WRITE,
    description: 'Mark a line as ending on `move` ON PURPOSE (Tabiya\'s "End here" on a ' +
      'Short-line bookmark): the [%tab end] marker goes on every place in the deck where `move`, ' +
      'played from the position, is the last move of its line. A deck run\'s Short lines never ' +
      'bookmarks such a line again, and its Short-line bookmark goes. Nothing is deleted. Undo ' +
      'with undo_last.',
    inputSchema: {
      type: 'object',
      properties: { deck: DECK, ...POSITION, move: { type: 'string', description: 'SAN of the line\'s last move.' } },
      required: ['deck', 'move'],
      additionalProperties: false
    }
  },
  {
    name: 'unlock_move',
    annotations: WRITE,
    description: 'Unlock a move (Tabiya\'s 🔓 Unlock): remove its [%tab ok …] marker — the ' +
      'engine\'s recorded "validated" verdict — at every place in the deck, so analysis ' +
      'may question it again.',
    inputSchema: {
      type: 'object',
      properties: { deck: DECK, ...POSITION, move: { type: 'string' } },
      required: ['deck', 'move'],
      additionalProperties: false
    }
  },
  {
    name: 'analyze_deck',
    annotations: WRITE,
    description: 'Put decks in Tabiya\'s analysis queue (the deck screen\'s Analyze): Stockfish ' +
      'searches every decision in the background, writes each eval into the PGN files ' +
      '([%tab e …]) and raises bookmarks where a better move exists or a line goes badly. ' +
      'Settings default to the ones last used in Tabiya\'s Analyze dialog. Can take hours ' +
      'for a big deck; read progress with analysis_queue.',
    inputSchema: {
      type: 'object',
      properties: {
        decks: { type: 'array', items: { type: 'string' }, description: 'Deck ids or names; "all" for every deck that is not archived.' },
        depth: { type: 'integer', minimum: 16, maximum: 40, description: 'Leave out to use the one depth set in Tabiya (Settings → Engine).' },
        slots: { type: 'integer', minimum: 1, maximum: 16, description: 'Ignored: one engine on every core runs the analysis.' },
        again: { type: 'boolean', description: 'Search again every position, replacing evals already written at this depth (a full re-analysis).' },
        short_lines: { type: 'boolean', description: 'Also raise a Short line bookmark for each line that ends before the move set in Tabiya (Settings → Analysis).' },
        long_lines: { type: 'integer', minimum: 1, maximum: 99, description: 'Also raise a Long line bookmark where a line goes on past this move (when the deck\'s run ends).' },
        winning_lines: { type: 'number', minimum: 0.5, maximum: 9, description: 'Also raise a Winning line bookmark where a line goes on once the deck\'s side is ahead by this many pawns (when the deck\'s run ends).' }
      },
      required: ['decks'],
      additionalProperties: false
    }
  },
  {
    name: 'analyze_bookmarks',
    annotations: WRITE,
    description: 'Put bookmarks in the analysis queue (the Bookmarks page\'s Analyze bookmarks), at the ' +
      'depth set in Settings. Writes nothing to the PGN files: each bookmark\'s Analyze screen then ' +
      'opens with the work done. A queue that is paused stays paused.',
    inputSchema: {
      type: 'object',
      properties: {
        decks: { type: 'array', items: { type: 'string' }, description: 'Deck ids or names; leave out for every deck' },
        again: { type: 'boolean', description: 'Search again the ones already analyzed at this depth' }
      }
    }
  },
  {
    name: 'analysis_queue',
    annotations: WRITE,
    description: 'Tabiya\'s analysis queue: "status" (every queued deck, its progress and ' +
      'what it found; finished decks with their summary), "pause", "resume", or "stop" ' +
      '(a deck, or the one running: what it found stays written and bookmarked).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'pause', 'resume', 'stop'], default: 'status' },
        deck: { ...DECK, description: 'For "stop": the deck to take off the queue. Omit for the one running.' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'export_analysis_job',
    annotations: WRITE,
    description: 'Server analysis: write what the analysis queue would search next (deck items and ' +
      'Analyze bookmarks items, in queue order, in the order Tabiya searches them) as a JOB FILE for ' +
      'tabiya-runner.mjs on another computer, which is copied beside it. Only positions leave: FENs, ' +
      'the user\'s moves at them and the walk settings; no PGN, file, deck or bookmark name (ids are ' +
      'opaque; Tabiya keeps which queue item each group is). Changes nothing in the queue or the files. ' +
      'Run the job with: node tabiya-runner.mjs <job.json> <results.jsonl> [--stockfish PATH] ' +
      '[--threads N] [--hash MB]; then import_analysis_results. Refused while the queue runs an item ' +
      'here: pause it first.',
    inputSchema: {
      type: 'object',
      properties: {
        items: { type: 'array', items: { type: 'string' }, description: 'Queue item ids (analysis_queue status) or deck ids; leave out for the whole queue.' },
        file: { type: 'string', description: 'Absolute path of the job file to write (a new name ending in .json, or an older Tabiya job to replace); ending in "/" = a folder, written as <folder>/<job id>/job.json. Leave out for Tabiya\'s own folder (the path is returned).' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'import_analysis_results',
    annotations: WRITE,
    description: 'Server analysis: read the runner\'s results file (JSONL) and write what a local ' +
      'run would have written — the same eval markers in the PGNs, the same .tabiya/analysis files, ' +
      'the same bookmarks — by running the exported queue items again here with the server\'s ' +
      'answers in place of Stockfish (no engine is started). A position or bookmark that changed ' +
      'since the export is not answered and stays in the queue; an item with nothing left leaves ' +
      'the queue with its usual notice. Importing the same file twice writes nothing new. The ' +
      'results must come from the same Stockfish version as Tabiya\'s. Refused while the queue ' +
      'runs an item here: pause it first. Partial results (a run still going) are fine.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Absolute path of the results file (JSONL).' },
        job: { type: 'string', description: 'The job id export_analysis_job returned; leave out to use the one named in the results file.' }
      },
      required: ['file'],
      additionalProperties: false
    }
  },
  {
    name: 'side_lines',
    annotations: WRITE,
    description: 'Find SIDE LINES waiting for a decision: variations at the user\'s OWN move ' +
      'that are not marked [%tab side] (reference lines Tabiya does not drill), and bookmark ' +
      'each (kind "sideline") — what the "Side lines" button on the Analysis page does. ' +
      'Decide each with settle_side_line. A side line already marked is drilled beside the ' +
      'main move and both answers count.',
    inputSchema: {
      type: 'object',
      properties: { decks: { type: 'array', items: { type: 'string' }, description: 'Deck ids or names; omit for all.' } },
      additionalProperties: false
    }
  },
  {
    name: 'settle_side_line',
    annotations: { ...WRITE, destructiveHint: true },
    description: 'Decide a side line at the user\'s own move: `side` is the variation\'s first ' +
      'move, played from the position, beside the main move. "keep": it stays, marked ' +
      '[%tab side], drilled with the main move. "drop": the variation is deleted. ' +
      '"promote-drop": it becomes the main line and the old main line is deleted. ' +
      '"promote-keep": it becomes the main line and the old one stays as a side line. In ' +
      'every file of the deck; its "sideline" bookmark goes. Undo with undo_last.',
    inputSchema: {
      type: 'object',
      properties: { deck: DECK, ...POSITION,
        side: { type: 'string', description: 'SAN of the side move.' },
        action: { type: 'string', enum: ['keep', 'drop', 'promote-drop', 'promote-keep'] } },
      required: ['deck', 'side', 'action'],
      additionalProperties: false
    }
  },
  {
    name: 'create_pgn',
    annotations: WRITE,
    description: 'Create a NEW PGN file in a deck\'s folder (never overwrites). `file` is the ' +
      'path inside the deck\'s folder, subfolders allowed (e.g. "1. e4 e5 2. Cf3/3. Ac4.pgn") — ' +
      'ask the user how they split their files, and follow the names the deck already uses ' +
      '(get_deck lists them). `moves`: the line from the start, SAN. Optional `headers` ' +
      '(e.g. {"Event": "…"}). The file is written as UTF-8 with a BOM when the deck\'s other ' +
      'files have one. Not undone by undo_last: tell the user the path.',
    inputSchema: {
      type: 'object',
      properties: { deck: DECK,
        file: { type: 'string' },
        moves: { type: 'string', description: 'SAN moves from the start position.' },
        headers: { type: 'object', additionalProperties: { type: 'string' } } },
      required: ['deck', 'file', 'moves'],
      additionalProperties: false
    }
  },
  {
    name: 'archive_deck',
    annotations: WRITE,
    description: 'Archive a deck the user no longer plays but wants to keep (e.g. for an ' +
      'occasional surprise): it leaves training, the home list and every total, and sits under ' +
      '"Archived" at the foot of the home screen, where it can still be explored. A flag in ' +
      '.tabiya/settings.json; its PGN files, progress and bookmarks are kept as they are. Its ' +
      'lines are ALSO REMOVED from every training set that has them (a set left empty is kept; ' +
      'the result names them): tell the user first (list_training_sets). An archived deck is ' +
      'READ-ONLY: every tool that would change it refuses until restore_deck (reading it still ' +
      'works). restore_deck undoes the archive but does not put those lines back.',
    inputSchema: { type: 'object', properties: { deck: DECK }, required: ['deck'], additionalProperties: false }
  },
  {
    name: 'restore_deck',
    annotations: WRITE,
    description: 'Bring an archived deck back (see archive_deck): into training and the totals, ' +
      'with its progress as it was (reviews that fell due meanwhile are due now). Lines that ' +
      'archive_deck took out of training sets are not put back.',
    inputSchema: { type: 'object', properties: { deck: DECK }, required: ['deck'], additionalProperties: false }
  },
  {
    name: 'settle_bookmark',
    annotations: { ...WRITE, destructiveHint: true },
    description: 'Decide a bookmark (ids from list_bookmarks). "keep": the user\'s move ' +
      'stands and is locked ([%tab ok], the eval the files hold), and ' +
      'the bookmark goes. "replace": the suggested move REPLACES the user\'s move everywhere ' +
      'the position occurs and is locked; the old continuations after it — their moves AND their comments — ' +
      'are DISCARDED (the result says how many moves) and the line ends in a stub to extend. ' +
      'Tell the user what will be lost, from get_deck, before replacing. "replace" only for a bookmark with ' +
      'a suggested move. A "conflict" bookmark (two replies in the files) is settled ' +
      'with replace_move: replace the losing reply with the winning one. Undo with undo_last.',
    inputSchema: {
      type: 'object',
      properties: {
        bookmark: { type: 'string' },
        action: { type: 'string', enum: ['keep', 'replace'] }
      },
      required: ['bookmark', 'action'],
      additionalProperties: false
    }
  },
  {
    name: 'add_bookmark',
    annotations: WRITE,
    description: 'Bookmark a position where it is the user\'s turn, to look at later. It ' +
      'appears in Tabiya\'s bookmark list and in .tabiya/bookmarks.md. PGN files are not changed.',
    inputSchema: {
      type: 'object',
      properties: { deck: DECK, ...POSITION },
      required: ['deck'],
      additionalProperties: false
    }
  },
  {
    name: 'remove_bookmark',
    annotations: WRITE,
    description: 'Remove a bookmark without deciding it (ids from list_bookmarks). PGN files are not changed.',
    inputSchema: {
      type: 'object',
      properties: { bookmark: { type: 'string' } },
      required: ['bookmark'],
      additionalProperties: false
    }
  },
  {
    name: 'drill_options',
    annotations: WRITE,
    description: 'Read or change the drill options, shared by every device through ' +
      '.tabiya/settings.json. With no argument it only reads them. boardLink: "fen" = the button ' +
      'under every board copies the FEN, "lichess" = it opens the position in Lichess\'s analysis ' +
      'board in the browser. sounds: false = no move sounds. engineLines: true = the Stockfish section beside the Analyze and Trim ' +
      'boards shows the lines Stockfish is searching, false = only its depth, speed and time ' +
      '(the lines folded away; a click on the section\'s heading does the same). engineOn: false = ' +
      'Stockfish is off on the Analyze and Trim screens: nothing follows the board, the eval and the ' +
      'section show what the analysis saved (the screen\'s own questions still search; E or the ' +
      'switch in the section\'s heading does the same). learnMode: the ' +
      'order moves never seen come in, for every deck: "progressive" = only after the move ' +
      'before them is known, "random" = any time, "line" = whole lines from start to end.',
    inputSchema: {
      type: 'object',
      properties: {
        boardLink: { type: 'string', enum: ['fen', 'lichess'] },
        sounds: { type: 'boolean' },
        engineLines: { type: 'boolean' },
        engineOn: { type: 'boolean' },
        learnMode: { type: 'string', enum: ['progressive', 'random', 'line'] }
      },
      additionalProperties: false
    }
  },
  {
    name: 'list_training_sets',
    annotations: READ,
    description: 'The training sets ("Custom training"): named selections of lines from the ' +
      'user\'s decks, trained on their own (e.g. what an opponent plays), with no progress of ' +
      'their own — every answer counts in the real deck. Each with its mode ("due" = the ' +
      'schedule, "all" = every move, due or not), its lines (deck + moves from the start; ' +
      '"found": false = no longer in the files) and how many moves of which deck it covers.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'add_to_training_set',
    annotations: WRITE,
    description: 'Add a line to a training set, creating the set when there is none of that ' +
      'name. The line is every move through a position of a deck: give the moves from the start ' +
      '(SAN, e.g. "1.e4 e6 2.d4 d5 3.exd5 exd5"); no moves = the whole deck. A line already ' +
      'covered is not added twice. Only .tabiya/training-sets.json is written; PGN files and ' +
      'progress are not changed.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The set, e.g. the opponent\'s name.' },
        deck: DECK,
        moves: { type: 'string', description: 'SAN moves from the start; empty for the whole deck.' }
      },
      required: ['name', 'deck'],
      additionalProperties: false
    }
  },
  {
    name: 'save_training_set',
    annotations: WRITE,
    description: 'Change a training set: its mode ("due" or "all"), a new name, or its lines ' +
      '(replaced by the list given: [{deck, moves}], moves as in add_to_training_set). Omitted ' +
      'fields stay as they are. PGN files and progress are not changed.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        mode: { type: 'string', enum: ['due', 'all'] },
        rename: { type: 'string' },
        lines: { type: 'array', items: { type: 'object', properties: {
          deck: DECK, moves: { type: 'string' } }, required: ['deck'], additionalProperties: false } }
      },
      required: ['name'],
      additionalProperties: false
    }
  },
  {
    name: 'delete_training_set',
    annotations: WRITE,
    description: 'Delete a training set by name (a copy goes to Tabiya\'s .trash). PGN files ' +
      'and progress are not changed.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
      additionalProperties: false
    }
  },
  {
    name: 'undo_last',
    annotations: WRITE,
    description: 'Take back the last change made to the PGN files — by this assistant or ' +
      'by the user in Tabiya — restoring the files exactly as they were. One step, and only ' +
      'while Tabiya stays open. Bookmark changes are not undone by this.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  }
];

// ⚠️ `annotations.readOnlyHint` is not decoration: it is what "Enable (read only)" filters
// on — hidden from tools/list by the launcher, refused by the bridge. And it FAILS SAFE:
// a tool counts as a read only when it says `readOnlyHint: true`, so a new tool that
// forgets the annotation is treated as a WRITE and refused in read-only mode, never the
// other way round.

const NAMES = new Set(TOOLS.map(t => t.name));
const isWrite = name => TOOLS.find(t => t.name === name)?.annotations?.readOnlyHint !== true;

// Three modes: "Disable / Enable (read only) / Enable (read/write)".
const MODES = ['off', 'read', 'write'];

/** The mode in a settings file's JSON. `{enabled:true}` is an older shape, which only
 *  ever meant the read tools that existed then — so it reads as 'read', never 'write'. */
function modeOf(json){
  if(MODES.includes(json?.mode)) return json.mode;
  return json?.enabled === true ? 'read' : 'off';
}

// Every call's arguments are checked against its inputSchema here, in ONE place, before
// the app sees them (mcp-bridge.js). The schemas are a contract, not documentation: a
// string where an integer belongs could reach Stockfish's stdin as an extra command.
// Only the keywords these schemas use are supported; an unknown keyword fails closed.
const KNOWN_KEYS = new Set(['type', 'properties', 'required', 'additionalProperties', 'items',
  'enum', 'minimum', 'maximum', 'default', 'description']);
function checkValue(schema, v, where){
  for(const k of Object.keys(schema))
    if(!KNOWN_KEYS.has(k)) return `${where}: schema keyword "${k}" is not supported`;
  if(schema.enum && !schema.enum.includes(v)) return `${where} must be one of: ${schema.enum.join(', ')}`;
  switch(schema.type){
    case 'object': {
      if(v === null || typeof v !== 'object' || Array.isArray(v)) return `${where} must be an object`;
      const props = schema.properties || {};
      for(const r of schema.required || [])
        if(v[r] === undefined) return `${where === 'arguments' ? '' : where + '.'}${r} is required`;
      for(const [k, val] of Object.entries(v)){
        const sub = props[k];
        const at = where === 'arguments' ? k : `${where}.${k}`;
        if(!sub){
          if(schema.additionalProperties === false) return `unknown argument: ${at}`;
          continue;
        }
        const err = checkValue(sub, val, at);
        if(err) return err;
      }
      return null;
    }
    case 'array': {
      if(!Array.isArray(v)) return `${where} must be an array`;
      if(schema.items) for(let i = 0; i < v.length; i++){
        const err = checkValue(schema.items, v[i], `${where}[${i}]`);
        if(err) return err;
      }
      return null;
    }
    case 'string': return typeof v === 'string' ? null : `${where} must be a string`;
    case 'boolean': return typeof v === 'boolean' ? null : `${where} must be true or false`;
    case 'integer':
    case 'number': {
      const ok = schema.type === 'integer' ? Number.isInteger(v) : Number.isFinite(v);
      if(!ok) return `${where} must be ${schema.type === 'integer' ? 'a whole number' : 'a number'}`;
      if(schema.minimum !== undefined && v < schema.minimum) return `${where} must be at least ${schema.minimum}`;
      if(schema.maximum !== undefined && v > schema.maximum) return `${where} must be at most ${schema.maximum}`;
      return null;
    }
    case undefined: return null;
    default: return `${where}: schema type "${schema.type}" is not supported`;
  }
}
/** null when `args` fit the tool's inputSchema, else a message for the assistant. */
function checkArgs(name, args){
  const tool = TOOLS.find(t => t.name === name);
  if(!tool) return `unknown tool: ${name}`;
  return checkValue(tool.inputSchema, args, 'arguments');
}

module.exports = { TOOLS, NAMES, MODES, isWrite, modeOf, checkArgs };
