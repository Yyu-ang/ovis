package sh.ovis.app;

import java.io.Closeable;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Base64;
import java.util.Enumeration;
import java.util.HashSet;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.CRC32;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import org.json.JSONException;
import org.json.JSONObject;

/** Signed Android web assets in private, no-backup storage. No extraction, file URLs or network fallback. */
final class WebBundleStore {
    static final int MAX_BYTES = 64 * 1024 * 1024;
    static final int MAX_MANIFEST = 4096;
    private static final Pattern ASSET = Pattern.compile("\\b(?:src|href)=\"/(assets/[^\"?#]+)\"");
    private static final Pattern PATH = Pattern.compile("[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*(/[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*)*");
    private final File dir;
    private final File state;
    private final String key;
    private final String app;
    private final String origin;
    private final int apk;
    private final int bundledVersion;

    WebBundleStore(File dir, String key, String app, String origin, int apk) {
        this(dir, key, app, origin, apk, 0);
    }

    WebBundleStore(File dir, String key, String app, String origin, int apk, int bundledVersion) {
        this.bundledVersion = bundledVersion;
        this.dir = dir;
        this.state = new File(dir, "state.json");
        this.key = key;
        this.app = app;
        this.origin = origin;
        this.apk = apk;
    }

    static final class Release {
        final int version;
        final int bytes;
        final String digest;
        final JSONObject receipt;

        Release(int version, int bytes, String digest, JSONObject receipt) {
            this.version = version;
            this.bytes = bytes;
            this.digest = digest;
            this.receipt = receipt;
        }

        String filename() { return digest + ".zip"; }
    }

    private static int number(JSONObject json, String field) throws JSONException, IOException {
        Object value = json.get(field);
        if (!(value instanceof Integer) || (int) value <= 0) throw new IOException("Invalid " + field);
        return (int) value;
    }

    Release verify(byte[] data, String signature) throws IOException {
        if (data.length > MAX_MANIFEST || signature.length() > 256) throw new IOException("Oversized web manifest");
        UpdateTrust.verify(data, signature, key);
        try {
            JSONObject json = new JSONObject(new String(data, StandardCharsets.UTF_8));
            if (!"ovis-android-web-v1".equals(json.get("kind")) || !app.equals(json.get("app")) || !origin.equals(json.get("origin"))
                || number(json, "bridge") != 1 || number(json, "api") != 1 || apk < number(json, "minApk") || apk > number(json, "maxApk")) {
                throw new IOException("Incompatible web update");
            }
            int bytes = number(json, "bytes");
            String digest = json.getString("sha256");
            if (bytes > MAX_BYTES || !digest.matches("[a-f0-9]{64}")) throw new IOException("Invalid web archive description");
            JSONObject receipt = new JSONObject().put("manifest", Base64.getEncoder().encodeToString(data)).put("signature", signature);
            return new Release(number(json, "version"), bytes, digest, receipt);
        } catch (JSONException malformed) {
            throw new IOException("Invalid web update manifest", malformed);
        }
    }

    private JSONObject read() throws IOException {
        if (!state.exists()) return new JSONObject();
        if (state.length() > 32768) throw new IOException("Oversized web update state");
        try {
            return new JSONObject(new String(Files.readAllBytes(state.toPath()), StandardCharsets.UTF_8));
        } catch (JSONException malformed) {
            throw new IOException("Invalid web update state", malformed);
        }
    }

    private void save(JSONObject value) throws IOException {
        File tmp = new File(dir, "state.tmp");
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            out.write(value.toString().getBytes(StandardCharsets.UTF_8));
            out.getFD().sync();
        }
        Files.move(tmp.toPath(), state.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
    }

    synchronized boolean newer(Release release) throws IOException {
        JSONObject current = read();
        return canStage(current, release);
    }

    // A trial must either confirm or give the last known good shell the next launch.
    // Check again at publication because the download can outlive another activity's startup.
    private boolean canStage(JSONObject state, Release release) {
        return !state.optBoolean("paused") && !state.has("trial") && release.version > Math.max(bundledVersion, state.optInt("high", 0));
    }

    synchronized boolean trialRunning() throws IOException { return read().has("trial"); }

    synchronized boolean paused() throws IOException { return read().optBoolean("paused"); }

    synchronized void pause(boolean paused) throws IOException {
        Files.createDirectories(dir.toPath());
        JSONObject current = read();
        try {
            if (paused) {
                current.remove("pending");
                current.remove("trial");
            }
            save(current.put("paused", paused));
        } catch (JSONException malformed) {
            throw new IOException(malformed);
        }
    }

    // The downloader is single-flight. Open activities keep their own file descriptor on Android.
    private synchronized void prune() throws IOException {
        JSONObject current = read();
        Set<String> keep = new HashSet<>();
        for (String slot : new String[] { "pending", "active", "previous" }) {
            JSONObject value = current.optJSONObject(slot);
            if (value == null) continue;
            try { keep.add(receipt(value).filename()); }
            catch (IOException invalid) { /* No longer trusted or compatible. */ }
        }
        File[] files = dir.listFiles();
        if (files == null) return;
        for (File file : files) {
            String name = file.getName();
            if ((name.startsWith("incoming-") && name.endsWith(".tmp"))
                || (name.matches("[a-f0-9]{64}[.]zip") && !keep.contains(name))) file.delete();
        }
    }

    /** One downloader. No state lock is held over network reads or archive validation. */
    boolean stage(Release release, InputStream input) throws IOException {
        if (!newer(release)) return false;
        Files.createDirectories(dir.toPath());
        prune();
        File tmp = File.createTempFile("incoming-", ".tmp", dir);
        try {
            try (FileOutputStream out = new FileOutputStream(tmp)) {
                int left = release.bytes;
                byte[] buffer = new byte[32768];
                for (int n; (n = input.read(buffer)) != -1; ) {
                    if ((left -= n) < 0) throw new IOException("Oversized web archive");
                    out.write(buffer, 0, n);
                }
                if (left != 0) throw new IOException("Truncated web archive");
                out.getFD().sync();
            }
            try (Bundle checked = open(release, tmp, false)) {
                byte[] buffer = new byte[32768];
                for (String path : checked.files) {
                    ZipEntry entry = checked.zip.getEntry(path);
                    long remaining = entry.getSize();
                    CRC32 crc = new CRC32();
                    try (InputStream stream = checked.stream(path)) {
                        for (int n; (n = stream.read(buffer)) != -1; ) {
                            if ((remaining -= n) < 0) throw new IOException("Expanded web asset too large");
                            crc.update(buffer, 0, n);
                        }
                    }
                    if (remaining != 0 || crc.getValue() != entry.getCrc()) throw new IOException("Damaged web asset");
                }
            }
            try {
                synchronized (this) {
                    JSONObject current = read();
                    if (!canStage(current, release)) return false;
                    Files.move(tmp.toPath(), new File(dir, release.filename()).toPath(),
                        StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
                    save(current.put("high", release.version).put("pending", release.receipt));
                    return true;
                }
            } catch (JSONException malformed) {
                throw new IOException(malformed);
            }
        } finally {
            tmp.delete();
        }
    }

    private Release receipt(JSONObject value) throws IOException {
        try {
            Release release = verify(Base64.getDecoder().decode(value.getString("manifest")), value.getString("signature"));
            // A new APK can contain a newer shell than the last confirmed or pending OTA.
            if (release.version <= bundledVersion) throw new IOException("Web update superseded by APK");
            return release;
        } catch (JSONException | IllegalArgumentException malformed) {
            throw new IOException(malformed);
        }
    }

    /** On the WebView request thread, once per Activity. Consume a trial before serving even its first byte.
     * If startup dies, the next Activity still knows the last confirmed version. */
    synchronized Bundle select() {
        try {
            JSONObject current = read();
            if (current.optBoolean("paused")) return null;
            JSONObject pending = current.optJSONObject("pending");
            if (current.has("trial")) {
                // The previous activity died or was restarted before confirming. Skip all
                // candidates on this launch, including one offered while the trial was running.
                pending = null;
                current.remove("trial");
                current.remove("pending");
                save(current);
            } else if (pending != null) {
                current.remove("pending");
                current.put("trial", current.getInt("high"));
                save(current);
            }
            for (String slot : new String[] { "pending", "active", "previous" }) {
                JSONObject value = slot.equals("pending") ? pending : current.optJSONObject(slot);
                if (value == null) continue;
                try {
                    Release release = receipt(value);
                    Bundle bundle = open(release, new File(dir, release.filename()), slot.equals("pending"));
                    if (slot.equals("previous")) {
                        current.remove("previous");
                        current.put("active", value);
                        try { save(current); }
                        catch (IOException unavailable) { bundle.close(); throw unavailable; }
                    }
                    return bundle;
                } catch (IOException | IllegalArgumentException invalid) {
                    if (slot.equals("pending")) {
                        current.remove("trial");
                        save(current);
                    }
                    // A missing, corrupt or incompatible copy cannot be used. Try the next local slot.
                }
            }
        } catch (IOException | JSONException unreadable) {
            // Without durable state we only serve the APK.
        }
        return null;
    }

    synchronized void confirm(Bundle bundle) throws IOException {
        if (!bundle.trial) return;
        JSONObject current = read();
        if (current.optBoolean("paused") || current.optInt("trial", 0) != bundle.release.version) return;
        try {
            current.remove("trial");
            current.put("previous", current.optJSONObject("active"));
            current.put("active", bundle.release.receipt);
            save(current);
            bundle.trial = false;
        } catch (JSONException malformed) {
            throw new IOException(malformed);
        }
    }

    static final class Bundle implements Closeable {
        final Release release;
        final Set<String> files = new HashSet<>();
        private final ZipFile zip;
        volatile boolean trial;

        Bundle(Release release, File archive, boolean trial) throws IOException {
            this.release = release;
            this.zip = new ZipFile(archive);
            this.trial = trial;
        }

        InputStream stream(String path) throws IOException {
            if (!files.contains(path)) throw new IOException("Unknown web asset");
            return zip.getInputStream(zip.getEntry(path));
        }

        @Override public void close() throws IOException { zip.close(); }
    }

    private static Bundle open(Release release, File archive, boolean trial) throws IOException {
        if (archive.length() != release.bytes) throw new IOException("Incorrect archive size");
        MessageDigest sha;
        try { sha = MessageDigest.getInstance("SHA-256"); }
        catch (NoSuchAlgorithmException missing) { throw new IOException(missing); }
        byte[] buffer = new byte[32768];
        try (InputStream in = Files.newInputStream(archive.toPath())) {
            for (int n; (n = in.read(buffer)) != -1; ) sha.update(buffer, 0, n);
        }
        if (!new java.math.BigInteger(1, sha.digest()).equals(new java.math.BigInteger(release.digest, 16))) {
            throw new IOException("Incorrect web archive digest");
        }
        Bundle bundle = new Bundle(release, archive, trial);
        try {
            long left = MAX_BYTES;
            String index = null;
            Enumeration<? extends ZipEntry> entries = bundle.zip.entries();
            while (entries.hasMoreElements()) {
                ZipEntry entry = entries.nextElement();
                String path = entry.getName();
                if (path.length() > 240 || !PATH.matcher(path).matches() || !bundle.files.add(path) || bundle.files.size() > 4096
                    || entry.getSize() < 0 || entry.getSize() > left || path.matches("(?i).*\\.(dex|apk|so|jar|class)$")) {
                    throw new IOException("Invalid web archive entry");
                }
                left -= entry.getSize();
                if (path.equals("index.html")) {
                    if (entry.getSize() > 512 * 1024) throw new IOException("Oversized index");
                    byte[] html = new byte[(int) entry.getSize()];
                    try (java.io.DataInputStream in = new java.io.DataInputStream(bundle.stream(path))) { in.readFully(html); }
                    index = new String(html, StandardCharsets.UTF_8);
                }
            }
            if (index == null || !index.contains("<meta name=\"ovis-shell\" content=\"relay\" />")
                || !bundle.files.contains("render.html") || !bundle.files.contains("manifest.webmanifest")) throw new IOException("Incomplete shell");
            Matcher required = ASSET.matcher(index);
            boolean script = false;
            while (required.find()) {
                if (!bundle.files.contains(required.group(1))) throw new IOException("Missing entry asset");
                if (required.group(1).endsWith(".js")) script = true;
            }
            if (!script) throw new IOException("Missing shell entry point");
            return bundle;
        } catch (IOException | RuntimeException invalid) {
            bundle.close();
            throw new IOException("Unreadable web archive", invalid);
        }
    }
}
