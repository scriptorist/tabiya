package com.scriptorist.tabiya;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Intent;
import android.content.UriPermission;
import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CharsetDecoder;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

/**
 * Reads a user-chosen folder of PGN files so decks can follow a Syncthing folder.
 *
 * Deliberately built on the Storage Access Framework rather than a file path plus
 * READ_EXTERNAL_STORAGE: SAF needs NO manifest permission at all, which keeps Tabiya's
 * permission list empty, and the tree grant is persistable, so the folder survives
 * reboots without the user re-picking it.
 *
 * Deliberately built on DocumentsContract rather than androidx.documentfile: the build
 * toolchain is fully offline and documentfile is not in the bundled Gradle cache.
 * DocumentsContract is part of the framework, so it costs no dependency.
 */
@CapacitorPlugin(name = "FolderSync")
public class FolderSyncPlugin extends Plugin {

    /** Guards against a pathological or looping directory tree. */
    private static final int MAX_DEPTH = 12;
    private static final int MAX_FILES = 5000;
    /** A repertoire PGN is a few KB; anything this big is not one. */
    private static final long MAX_FILE_BYTES = 4L * 1024 * 1024;

    /**
     * Folder and file reads run several at a time. Each one is a round trip to Android's
     * document provider, slow on its own; the provider answers several callers at once.
     */
    private static final int READERS = 8;
    private final ExecutorService readers = Executors.newFixedThreadPool(READERS);

    /** Runs the tasks on the readers; the answers come back in the tasks' order. */
    private <T> List<T> inParallel(List<Callable<T>> tasks) throws Exception {
        List<Future<T>> running = new ArrayList<>();
        for (Callable<T> t : tasks) running.add(readers.submit(t));
        List<T> out = new ArrayList<>();
        try {
            for (Future<T> f : running) out.add(f.get());
        } catch (ExecutionException e) {
            for (Future<T> f : running) f.cancel(false);
            throw e.getCause() instanceof Exception ? (Exception) e.getCause() : e;
        }
        return out;
    }

    @Override
    protected void handleOnDestroy() {
        readers.shutdown();
        super.handleOnDestroy();
    }

    /**
     * Relative path -> SAF document id, from the most recent list() call. read() takes
     * the relative paths the web layer knows about, and this saves walking the whole
     * tree again to turn them back into document ids.
     */
    private final Map<String, String> docIdCache = new HashMap<>();
    private String cachedTreeUri = null;

    /**
     * The same for the hidden .json files (each deck's progress), so readFiles() right after
     * a list() does not list every folder a second time. Only while the listing is fresh: a
     * provider may give a replaced file a new id.
     */
    private final Map<String, String> hiddenIdCache = new HashMap<>();
    private long hiddenIdsAt = 0;
    private static final long HIDDEN_IDS_MS = 10_000;

    // ------------------------------------------------------------------
    // pick
    // ------------------------------------------------------------------
    @PluginMethod
    public void pick(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        // WRITE as well as READ: progress and settings are saved into the
        // folder's hidden .tabiya/ directory. Still zero manifest permissions — SAF
        // grants are per-folder and user-given.
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        startActivityForResult(call, intent, "pickResult");
    }

    @ActivityCallback
    private void pickResult(PluginCall call, ActivityResult result) {
        if (call == null) return;

        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null
                || result.getData().getData() == null) {
            call.reject("No folder was chosen.", "ABORTED");
            return;
        }

        Uri treeUri = result.getData().getData();
        try {
            // Without this the grant dies with the activity and the next launch could
            // not read the folder — which is the entire point of the feature.
            getContext().getContentResolver().takePersistableUriPermission(
                    treeUri, Intent.FLAG_GRANT_READ_URI_PERMISSION
                            | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        } catch (SecurityException e) {
            call.reject("Android would not grant lasting access to that folder: " + e.getMessage());
            return;
        }

        JSObject ret = new JSObject();
        ret.put("uri", treeUri.toString());
        ret.put("name", displayNameOfTree(treeUri));
        call.resolve(ret);
    }

    // ------------------------------------------------------------------
    // check
    // ------------------------------------------------------------------
    /** Is the persisted grant still ours? The user can revoke it in Android settings. */
    @PluginMethod
    public void check(PluginCall call) {
        String uri = call.getString("uri");
        JSObject ret = new JSObject();
        ret.put("ok", uri != null && hasPersistedRead(Uri.parse(uri)));
        // A folder picked with read access only holds a read-only grant; the web layer uses this
        // to tell the user to re-pick once rather than failing every save silently.
        ret.put("write", uri != null && hasPersistedWrite(Uri.parse(uri)));
        call.resolve(ret);
    }

    private boolean hasPersistedRead(Uri treeUri) {
        for (UriPermission p : getContext().getContentResolver().getPersistedUriPermissions()) {
            if (p.isReadPermission() && p.getUri().equals(treeUri)) return true;
        }
        return false;
    }

    private boolean hasPersistedWrite(Uri treeUri) {
        for (UriPermission p : getContext().getContentResolver().getPersistedUriPermissions()) {
            if (p.isWritePermission() && p.getUri().equals(treeUri)) return true;
        }
        return false;
    }

    // ------------------------------------------------------------------
    // list
    // ------------------------------------------------------------------
    @PluginMethod
    public void list(PluginCall call) {
        String uriStr = call.getString("uri");
        if (uriStr == null) { call.reject("No folder uri was given."); return; }

        Uri treeUri = Uri.parse(uriStr);
        if (!hasPersistedRead(treeUri)) {
            call.reject("Tabiya no longer has permission to read that folder.", "NO_PERMISSION");
            return;
        }

        List<JSObject> entries = new ArrayList<>();
        List<String> hidden = new ArrayList<>();
        docIdCache.clear();
        hiddenIdCache.clear();
        cachedTreeUri = uriStr;
        hiddenIdsAt = android.os.SystemClock.elapsedRealtime();

        try {
            walk(treeUri, entries, hidden);
        } catch (Exception e) {
            call.reject("Could not read that folder: " + e.getMessage());
            return;
        }

        JSArray arr = new JSArray();
        for (JSObject o : entries) arr.put(o);

        JSObject ret = new JSObject();
        ret.put("entries", arr);
        // The web layer picks the conflict copies of its progress files out of these.
        JSArray dots = new JSArray();
        for (String path : hidden) dots.put(path);
        ret.put("hidden", dots);
        // At the cap the listing is partial: the web layer then removes no deck.
        ret.put("truncated", entries.size() >= MAX_FILES);
        call.resolve(ret);
    }

    /** One folder of the tree: its path from the root and, once listed, what is in it. */
    private static final class Folder {
        final String docId, path;
        final List<Folder> folders = new ArrayList<>();
        final List<JSObject> files = new ArrayList<>();
        final List<String> fileIds = new ArrayList<>();
        final List<String> hidden = new ArrayList<>();   // hidden .json files
        final List<String> hiddenIds = new ArrayList<>();
        Folder(String docId, String path) { this.docId = docId; this.path = path; }
    }

    /** Lists the tree one level at a time, the folders of a level in parallel. */
    private void walk(Uri treeUri, List<JSObject> out, List<String> hidden) throws Exception {
        List<Folder> level = new ArrayList<>();
        level.add(new Folder(DocumentsContract.getTreeDocumentId(treeUri), ""));
        for (int depth = 0; depth <= MAX_DEPTH && !level.isEmpty(); depth++) {
            List<Callable<Folder>> tasks = new ArrayList<>();
            for (Folder f : level) tasks.add(() -> listFolder(treeUri, f));
            List<Folder> next = new ArrayList<>();
            for (Folder f : inParallel(tasks)) {
                hidden.addAll(f.hidden);
                for (int i = 0; i < f.hidden.size(); i++) hiddenIdCache.put(f.hidden.get(i), f.hiddenIds.get(i));
                for (int i = 0; i < f.files.size(); i++) {
                    if (out.size() >= MAX_FILES) return;
                    out.add(f.files.get(i));
                    docIdCache.put(f.files.get(i).getString("path"), f.fileIds.get(i));
                }
                next.addAll(f.folders);
            }
            level = next;
        }
    }

    private Folder listFolder(Uri treeUri, Folder folder) {
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, folder.docId);
        ContentResolver resolver = getContext().getContentResolver();

        // try-with-resources: a leaked cursor here would leak per sync, every launch.
        try (Cursor c = resolver.query(childrenUri, new String[]{
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE,
                DocumentsContract.Document.COLUMN_SIZE,
                DocumentsContract.Document.COLUMN_LAST_MODIFIED
        }, null, null, null)) {
            // A folder the provider will not list fails the scan: skipping it would
            // look exactly like its openings having been deleted.
            if (c == null) throw new RuntimeException("the folder \"" + (folder.path.isEmpty() ? "." : folder.path) + "\" could not be listed");

            while (c.moveToNext()) {
                String docId = c.getString(0);
                String name = c.getString(1);
                String mime = c.getString(2);
                long size = c.isNull(3) ? -1 : c.getLong(3);
                long modified = c.isNull(4) ? 0 : c.getLong(4);

                if (name == null) continue;
                if (name.startsWith(".") && name.endsWith(".json")) {
                    folder.hidden.add(folder.path.isEmpty() ? name : folder.path + "/" + name);
                    folder.hiddenIds.add(docId);
                }
                // Sync conflicts and editor droppings: never repertoire files.
                if (name.startsWith(".") || name.equals("__MACOSX")) continue;

                String path = folder.path.isEmpty() ? name : folder.path + "/" + name;

                if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)) {
                    folder.folders.add(new Folder(docId, path));
                } else {
                    if (!name.toLowerCase().endsWith(".pgn")) continue;
                    JSObject o = new JSObject();
                    o.put("path", path);
                    o.put("size", size);
                    o.put("modified", modified);
                    folder.files.add(o);
                    folder.fileIds.add(docId);
                }
            }
        }
        return folder;
    }

    // ------------------------------------------------------------------
    // read
    // ------------------------------------------------------------------
    @PluginMethod
    public void read(PluginCall call) {
        String uriStr = call.getString("uri");
        JSArray paths = call.getArray("paths");
        if (uriStr == null || paths == null) { call.reject("read needs a uri and paths."); return; }

        Uri treeUri = Uri.parse(uriStr);
        if (!hasPersistedRead(treeUri)) {
            call.reject("Tabiya no longer has permission to read that folder.", "NO_PERMISSION");
            return;
        }

        List<String> wanted;
        try { wanted = paths.toList(); }
        catch (Exception e) { call.reject("Bad paths argument."); return; }

        // A read without a preceding list (or after the process was killed between the
        // two) has an empty cache; rebuild it rather than failing.
        if (!uriStr.equals(cachedTreeUri) || docIdCache.isEmpty()) {
            docIdCache.clear();
            hiddenIdCache.clear();
            cachedTreeUri = uriStr;
            hiddenIdsAt = android.os.SystemClock.elapsedRealtime();
            try {
                walk(treeUri, new ArrayList<>(), new ArrayList<>());
            } catch (Exception e) {
                call.reject("Could not read that folder: " + e.getMessage());
                return;
            }
        }

        JSArray files = new JSArray();
        JSArray failed = new JSArray();

        List<Callable<JSObject>> tasks = new ArrayList<>();
        for (String path : wanted) {
            String docId = docIdCache.get(path);
            tasks.add(() -> docId == null ? null : readOne(treeUri, docId, path));
        }
        try {
            List<JSObject> read = inParallel(tasks);
            for (int i = 0; i < read.size(); i++) {
                if (read.get(i) == null) failed.put(wanted.get(i)); else files.put(read.get(i));
            }
        } catch (Exception e) {
            call.reject("Could not read that folder: " + e.getMessage());
            return;
        }

        JSObject ret = new JSObject();
        ret.put("files", files);
        ret.put("failed", failed);
        call.resolve(ret);
    }

    /** { path, text, enc }, or null when the file could not be read. */
    private JSObject readOne(Uri treeUri, String docId, String path) {
        try {
            byte[] bytes = readAll(DocumentsContract.buildDocumentUriUsingTree(treeUri, docId));
            if (bytes == null) return null;
            String[] d = decode(bytes);
            JSObject o = new JSObject();
            o.put("path", path);
            o.put("text", d[0]);
            o.put("enc", d[1]);
            return o;
        } catch (Exception e) {
            return null;
        }
    }

    private byte[] readAll(Uri fileUri) throws Exception {
        try (InputStream in = getContext().getContentResolver().openInputStream(fileUri)) {
            if (in == null) return null;
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[16 * 1024];
            int n;
            long total = 0;
            while ((n = in.read(buf)) > 0) {
                total += n;
                if (total > MAX_FILE_BYTES) return null;   // not a repertoire file
                bos.write(buf, 0, n);
            }
            return bos.toByteArray();
        }
    }

    /**
     * Mirrors encoding.js: decode strictly as UTF-8 and fall back to Windows-1252, rather
     * than letting a Latin-1 PGN litter the movetext with replacement characters. A BOM
     * stays in the text (Java's decoder keeps U+FEFF), so a write puts back what was read.
     * Returns { text, enc } with enc "utf8" or "cp1252".
     */
    private String[] decode(byte[] bytes) {
        CharsetDecoder strict = StandardCharsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT);
        try {
            return new String[]{ strict.decode(ByteBuffer.wrap(bytes)).toString(), "utf8" };
        } catch (CharacterCodingException e) {
            return new String[]{ decode1252(bytes), "cp1252" };
        }
    }

    /**
     * Windows-1252 as the WHATWG Encoding Standard (and so the web and desktop builds)
     * defines it: the five bytes the code page leaves undefined map to U+0081, U+008D,
     * U+008F, U+0090, U+009D. Java's own windows-1252 turns them into U+FFFD, which could
     * never be written back; this table makes every byte round-trip.
     */
    private static final char[] CP1252_80 = {
        0x20AC, 0x0081, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021,
        0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0x008D, 0x017D, 0x008F,
        0x0090, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014,
        0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x009D, 0x017E, 0x0178
    };

    static String decode1252(byte[] bytes) {
        char[] out = new char[bytes.length];
        for (int i = 0; i < bytes.length; i++) {
            int b = bytes[i] & 0xFF;
            out[i] = (b >= 0x80 && b < 0xA0) ? CP1252_80[b - 0x80] : (char) b;
        }
        return new String(out);
    }

    /** Text → Windows-1252 bytes; null when a character has no byte (the caller says so). */
    static byte[] encode1252(String text) {
        byte[] out = new byte[text.length()];
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            if (c < 0x80 || (c >= 0xA0 && c <= 0xFF)) { out[i] = (byte) c; continue; }
            int b = -1;
            for (int k = 0; k < CP1252_80.length; k++) if (CP1252_80[k] == c) { b = 0x80 + k; break; }
            if (b < 0) return null;
            out[i] = (byte) b;
        }
        return out;
    }

    // ------------------------------------------------------------------
    // readFile / writeFile — the hidden .tabiya/ state files
    // ------------------------------------------------------------------
    // These take a slash path relative to the tree root and resolve it component by
    // component. They cannot share walk()'s cache: that walk only records .pgn files
    // and deliberately skips dot-names, and .tabiya/ is exactly a dot-name.

    /** Child docId under parentDocId whose display name is `name`, or null. */
    private String findChild(Uri treeUri, String parentDocId, String name) {
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId);
        try (Cursor c = getContext().getContentResolver().query(childrenUri, new String[]{
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME
        }, null, null, null)) {
            if (c == null) return null;
            while (c.moveToNext()) {
                if (name.equals(c.getString(1))) return c.getString(0);
            }
        }
        return null;
    }

    @PluginMethod
    public void readFile(PluginCall call) {
        String uriStr = call.getString("uri");
        String path = call.getString("path");
        if (uriStr == null || path == null) { call.reject("readFile needs a uri and a path."); return; }

        Uri treeUri = Uri.parse(uriStr);
        if (!hasPersistedRead(treeUri)) {
            call.reject("Tabiya no longer has permission to read that folder.", "NO_PERMISSION");
            return;
        }

        try {
            String docId = DocumentsContract.getTreeDocumentId(treeUri);
            for (String part : path.split("/")) {
                if (part.isEmpty()) continue;
                docId = findChild(treeUri, docId, part);
                if (docId == null) { call.reject("No such file: " + path, "NOT_FOUND"); return; }
            }
            byte[] bytes = readAll(DocumentsContract.buildDocumentUriUsingTree(treeUri, docId));
            if (bytes == null) { call.reject("No such file: " + path, "NOT_FOUND"); return; }
            String[] d = decode(bytes);
            JSObject ret = new JSObject();
            ret.put("text", d[0]);
            ret.put("enc", d[1]);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Could not read " + path + ": " + e.getMessage());
        }
    }

    /** Display name -> document id of everything in one folder, hidden files included. */
    private Map<String, String> childrenOf(Uri treeUri, String parentDocId) {
        Map<String, String> out = new HashMap<>();
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId);
        try (Cursor c = getContext().getContentResolver().query(childrenUri, new String[]{
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME
        }, null, null, null)) {
            // Not listed is not empty: the caller must not take its files for missing ones.
            if (c == null) throw new RuntimeException("a folder could not be listed");
            while (c.moveToNext()) if (c.getString(1) != null) out.put(c.getString(1), c.getString(0));
        }
        return out;
    }

    /**
     * readFile for many paths at once. Every folder on the way is listed ONCE, however many
     * of the files are in it, and a file that a list() moments ago saw is opened directly
     * (one that cannot be is looked up as the others are). A path in neither `files` nor
     * `failed` does not exist.
     */
    @PluginMethod
    public void readFiles(PluginCall call) {
        String uriStr = call.getString("uri");
        JSArray paths = call.getArray("paths");
        if (uriStr == null || paths == null) { call.reject("readFiles needs a uri and paths."); return; }

        Uri treeUri = Uri.parse(uriStr);
        if (!hasPersistedRead(treeUri)) {
            call.reject("Tabiya no longer has permission to read that folder.", "NO_PERMISSION");
            return;
        }

        try {
            List<String> wanted = new ArrayList<>(paths.<String>toList());
            JSArray files = new JSArray();
            JSArray failed = new JSArray();
            if (uriStr.equals(cachedTreeUri)
                    && android.os.SystemClock.elapsedRealtime() - hiddenIdsAt < HIDDEN_IDS_MS) {
                List<Callable<JSObject>> direct = new ArrayList<>();
                for (String path : wanted) {
                    String id = hiddenIdCache.get(path);
                    if (id != null) direct.add(() -> readOne(treeUri, id, path));
                }
                for (JSObject o : inParallel(direct)) {
                    if (o == null) continue;
                    files.put(o);
                    wanted.remove(o.getString("path"));
                }
            }
            Map<String, String> ids = new HashMap<>();      // path -> document id, found so far
            ids.put("", DocumentsContract.getTreeDocumentId(treeUri));
            Set<String> level = new LinkedHashSet<>();
            level.add("");
            for (int depth = 1; !level.isEmpty(); depth++) {
                List<String> folders = new ArrayList<>(level);
                List<Callable<Map<String, String>>> lists = new ArrayList<>();
                for (String f : folders) lists.add(() -> childrenOf(treeUri, ids.get(f)));
                List<Map<String, String>> children = inParallel(lists);
                level.clear();
                for (String path : wanted) {
                    String[] parts = path.split("/");
                    if (parts.length < depth) continue;
                    String parent = String.join("/", java.util.Arrays.copyOf(parts, depth - 1));
                    int at = folders.indexOf(parent);
                    String id = at < 0 ? null : children.get(at).get(parts[depth - 1]);
                    if (id == null) continue;
                    String here = parent.isEmpty() ? parts[depth - 1] : parent + "/" + parts[depth - 1];
                    ids.put(here, id);
                    if (parts.length > depth) level.add(here);
                }
            }

            List<String> found = new ArrayList<>();
            List<Callable<JSObject>> tasks = new ArrayList<>();
            for (String path : wanted) {
                String id = ids.get(path);
                if (id == null) continue;
                found.add(path);
                tasks.add(() -> readOne(treeUri, id, path));
            }
            List<JSObject> read = inParallel(tasks);
            for (int i = 0; i < read.size(); i++) {
                if (read.get(i) == null) failed.put(found.get(i)); else files.put(read.get(i));
            }
            JSObject ret = new JSObject();
            ret.put("files", files);
            ret.put("failed", failed);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Could not read that folder: " + e.getMessage());
        }
    }

    /**
     * MIME type for a file we are about to create. This matters far more than it
     * looks: a provider that disagrees with the name APPENDS its own extension, so
     * creating "bookmarks.md" as application/json produces "bookmarks.md.json" —
     * after which findChild() never matches again and every write adds another
     * "bookmarks.md (1).json". Give it the type the extension already implies.
     */
    private static String mimeFor(String name) {
        String lower = name.toLowerCase();
        if (lower.endsWith(".json")) return "application/json";
        if (lower.endsWith(".md")) return "text/markdown";
        return "text/plain";
    }

    /** Display name of a document, or null. */
    private String displayNameOf(Uri docUri) {
        try (Cursor c = getContext().getContentResolver().query(docUri, new String[]{
                DocumentsContract.Document.COLUMN_DISPLAY_NAME
        }, null, null, null)) {
            if (c != null && c.moveToFirst()) return c.getString(0);
        } catch (Exception ignored) { }
        return null;
    }

    /**
     * Belt and braces for the same failure: whatever mime we pass, a provider is free
     * to rename what it just created. If the name on disk is not the name asked for,
     * rename it back — otherwise the next write cannot find the file and forks it.
     * A provider that refuses the rename leaves the file it made; one stray file is
     * bad, an endless series of them is what this prevents.
     */
    private Uri forceName(ContentResolver resolver, Uri fileUri, String name) {
        String actual = displayNameOf(fileUri);
        if (actual == null || actual.equals(name)) return fileUri;
        try {
            Uri renamed = DocumentsContract.renameDocument(resolver, fileUri, name);
            if (renamed != null) return renamed;
        } catch (Exception ignored) { }
        return fileUri;
    }

    @PluginMethod
    public void writeFile(PluginCall call) {
        String uriStr = call.getString("uri");
        String path = call.getString("path");
        String text = call.getString("text");
        if (uriStr == null || path == null || text == null) {
            call.reject("writeFile needs a uri, a path and text.");
            return;
        }
        // A PGN read as Windows-1252 is written back in it (enc "cp1252"); a character
        // it cannot hold is refused BEFORE anything is created or truncated, with the
        // message pgnfiles.js looks for to offer converting the file to UTF-8.
        byte[] payload;
        if ("cp1252".equals(call.getString("enc"))) {
            payload = encode1252(text);
            if (payload == null) {
                call.reject("TABIYA_NOT_1252: " + path + " holds a character Windows-1252 cannot save.");
                return;
            }
        } else {
            payload = text.getBytes(StandardCharsets.UTF_8);
        }

        Uri treeUri = Uri.parse(uriStr);
        if (!hasPersistedWrite(treeUri)) {
            // A read-only grant cannot write; the web layer
            // turns this code into a "choose the folder again" message.
            call.reject("Tabiya has no permission to write in that folder.", "NO_WRITE");
            return;
        }

        ContentResolver resolver = getContext().getContentResolver();
        try {
            String[] parts = path.split("/");
            String dirDocId = DocumentsContract.getTreeDocumentId(treeUri);

            // Walk (and create) the directories on the way to the file.
            for (int i = 0; i < parts.length - 1; i++) {
                if (parts[i].isEmpty()) continue;
                String next = findChild(treeUri, dirDocId, parts[i]);
                if (next == null) {
                    Uri dirUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, dirDocId);
                    Uri created = DocumentsContract.createDocument(resolver, dirUri,
                            DocumentsContract.Document.MIME_TYPE_DIR, parts[i]);
                    if (created == null) throw new Exception("could not create folder " + parts[i]);
                    next = DocumentsContract.getDocumentId(created);
                }
                dirDocId = next;
            }

            String name = parts[parts.length - 1];
            String fileDocId = findChild(treeUri, dirDocId, name);
            Uri fileUri;
            if (fileDocId == null) {
                // Only create when absent: SAF silently renames on collision ("x (1).json"),
                // which would fork the state file forever.
                Uri dirUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, dirDocId);
                fileUri = DocumentsContract.createDocument(resolver, dirUri, mimeFor(name), name);
                if (fileUri == null) throw new Exception("could not create " + name);
                fileUri = forceName(resolver, fileUri, name);
            } else {
                fileUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, fileDocId);
            }

            // "wt": truncate. A shorter rewrite over plain "w" would leave the old
            // file's tail behind and the JSON would never parse again.
            try (java.io.OutputStream out = resolver.openOutputStream(fileUri, "wt")) {
                if (out == null) throw new Exception("could not open for writing");
                out.write(payload);
            }
            call.resolve();
        } catch (Exception e) {
            call.reject("Could not write " + path + ": " + e.getMessage());
        }
    }

    /**
     * Deletes one file under the tree — only used to clean up a renamed .tabiya/
     * state file (an older progress file name). A path that does not
     * resolve counts as success: the goal is "this file must not exist".
     */
    @PluginMethod
    public void deleteFile(PluginCall call) {
        String uriStr = call.getString("uri");
        String path = call.getString("path");
        if (uriStr == null || path == null) { call.reject("deleteFile needs a uri and a path."); return; }

        Uri treeUri = Uri.parse(uriStr);
        if (!hasPersistedWrite(treeUri)) {
            call.reject("Tabiya has no permission to write in that folder.", "NO_WRITE");
            return;
        }

        try {
            String docId = DocumentsContract.getTreeDocumentId(treeUri);
            for (String part : path.split("/")) {
                if (part.isEmpty()) continue;
                docId = findChild(treeUri, docId, part);
                if (docId == null) { call.resolve(); return; }   // already gone
            }
            DocumentsContract.deleteDocument(getContext().getContentResolver(),
                    DocumentsContract.buildDocumentUriUsingTree(treeUri, docId));
            call.resolve();
        } catch (Exception e) {
            call.reject("Could not delete " + path + ": " + e.getMessage());
        }
    }

    /**
     * Renames one file in place — the second half of the PGN write path's
     * temp-and-swap: the verified "x.pgn.tmp" becomes "x.pgn" only after the
     * original is gone. Same-directory renames only; SAF has no cross-directory move
     * worth trusting across providers, and the swap never needs one.
     */
    @PluginMethod
    public void rename(PluginCall call) {
        String uriStr = call.getString("uri");
        String path = call.getString("path");
        String newName = call.getString("newName");
        if (uriStr == null || path == null || newName == null) {
            call.reject("rename needs a uri, a path and a newName.");
            return;
        }

        Uri treeUri = Uri.parse(uriStr);
        if (!hasPersistedWrite(treeUri)) {
            call.reject("Tabiya has no permission to write in that folder.", "NO_WRITE");
            return;
        }

        try {
            String docId = DocumentsContract.getTreeDocumentId(treeUri);
            for (String part : path.split("/")) {
                if (part.isEmpty()) continue;
                docId = findChild(treeUri, docId, part);
                if (docId == null) { call.reject("No such file: " + path, "NOT_FOUND"); return; }
            }
            ContentResolver resolver = getContext().getContentResolver();
            Uri fileUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
            Uri renamed = DocumentsContract.renameDocument(resolver, fileUri, newName);
            // A provider may "rename" to a mangled name (see mimeFor);
            // force it back so the caller finds the file it asked for.
            forceName(resolver, renamed != null ? renamed : fileUri, newName);
            call.resolve();
        } catch (Exception e) {
            call.reject("Could not rename " + path + ": " + e.getMessage());
        }
    }

    // ------------------------------------------------------------------
    // openLichess: "Open in Lichess" under the boards, a setting.
    // Hands ONE kind of URL to the system browser, only on the user's tap. Tabiya
    // itself has no INTERNET permission: the browser does the fetching.
    // ------------------------------------------------------------------
    @PluginMethod
    public void openLichess(PluginCall call) {
        String url = call.getString("url");
        if (url == null || !url.matches("^https://lichess\\.org/analysis/[\\w/\\-]+(\\?color=(white|black))?$")) {
            call.reject("not a Lichess analysis link"); return;
        }
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(i);
            call.resolve();
        } catch (Exception e) {
            call.reject("no browser");
        }
    }

    // ------------------------------------------------------------------
    // release
    // ------------------------------------------------------------------
    @PluginMethod
    public void release(PluginCall call) {
        String uriStr = call.getString("uri");
        if (uriStr != null) {
            try {
                Uri u = Uri.parse(uriStr);
                int flags = Intent.FLAG_GRANT_READ_URI_PERMISSION;
                if (hasPersistedWrite(u)) flags |= Intent.FLAG_GRANT_WRITE_URI_PERMISSION;
                getContext().getContentResolver().releasePersistableUriPermission(u, flags);
            } catch (Exception ignored) {
                // Already released, or never held: nothing to undo either way.
            }
        }
        docIdCache.clear();
        cachedTreeUri = null;
        call.resolve();
    }

    // ------------------------------------------------------------------
    private String displayNameOfTree(Uri treeUri) {
        try {
            Uri docUri = DocumentsContract.buildDocumentUriUsingTree(
                    treeUri, DocumentsContract.getTreeDocumentId(treeUri));
            try (Cursor c = getContext().getContentResolver().query(docUri,
                    new String[]{DocumentsContract.Document.COLUMN_DISPLAY_NAME},
                    null, null, null)) {
                if (c != null && c.moveToFirst()) {
                    String n = c.getString(0);
                    if (n != null) return n;
                }
            }
        } catch (Exception ignored) {
            // Fall through to the raw id below.
        }
        String id = DocumentsContract.getTreeDocumentId(treeUri);
        return id != null ? id : treeUri.getLastPathSegment();
    }
}
