package sh.ovis.app;

import static org.junit.Assert.*;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.Signature;
import java.security.spec.ECGenParameterSpec;
import java.util.Base64;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import org.json.JSONObject;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class WebBundleStoreTest {
    @Rule public TemporaryFolder folder = new TemporaryFolder();
    private static final String APP = "sh.ovis.app.webai38";
    private static final String ORIGIN = "https://app.ovis.sh";
    private KeyPair pair;
    private WebBundleStore store;
    private File root;

    @Before public void setup() throws Exception {
        KeyPairGenerator keys = KeyPairGenerator.getInstance("EC");
        keys.initialize(new ECGenParameterSpec("secp256r1"));
        pair = keys.generateKeyPair();
        root = folder.newFolder();
        store = reopen(123644);
    }

    private WebBundleStore reopen(int apk) {
        return new WebBundleStore(root, Base64.getEncoder().encodeToString(pair.getPublic().getEncoded()), APP, ORIGIN, apk);
    }

    private String sign(byte[] manifest) throws Exception {
        Signature signer = Signature.getInstance("SHA256withECDSA");
        signer.initSign(pair.getPrivate());
        signer.update(manifest);
        return Base64.getEncoder().encodeToString(signer.sign());
    }

    private static byte[] zip(String script) throws Exception {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        try (ZipOutputStream zip = new ZipOutputStream(bytes)) {
            for (String path : new String[] {"index.html", "render.html", "manifest.webmanifest", script}) {
                zip.putNextEntry(new ZipEntry(path));
                String html = "<meta name=\"ovis-shell\" content=\"relay\" /><script src=\"/assets/main.js\"></script>";
                zip.write((path.equals("index.html") ? html : path).getBytes(StandardCharsets.UTF_8));
                zip.closeEntry();
            }
        }
        return bytes.toByteArray();
    }

    private JSONObject manifest(int version, byte[] zip) throws Exception {
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(zip);
        return new JSONObject().put("kind", "ovis-android-web-v1").put("app", APP).put("origin", ORIGIN)
            .put("version", version).put("bridge", 1).put("api", 1).put("minApk", 123644).put("maxApk", 123699)
            .put("bytes", zip.length).put("sha256", String.format("%064x", new java.math.BigInteger(1, digest)));
    }

    private WebBundleStore.Release verify(JSONObject json) throws Exception {
        byte[] manifest = json.toString().getBytes(StandardCharsets.UTF_8);
        return store.verify(manifest, sign(manifest));
    }

    private WebBundleStore.Release stage(int version) throws Exception {
        byte[] zip = zip("assets/main.js");
        WebBundleStore.Release release = verify(manifest(version, zip));
        store.stage(release, new ByteArrayInputStream(zip));
        return release;
    }

    private void confirm(int version) throws Exception {
        try (WebBundleStore.Bundle trial = store.select()) {
            assertTrue(trial.trial);
            assertEquals(version, trial.release.version);
            store.confirm(trial);
            assertFalse(trial.trial);
        }
    }

    @Test public void offlineUpgradeAndNativeCompatibility() throws Exception {
        assertNull(store.select());
        stage(1);
        confirm(1);
        try (WebBundleStore.Bundle stable = reopen(123645).select()) {
            assertFalse(stable.trial);
            assertTrue(stable.stream("assets/main.js").read() >= 0);
            assertThrows(IOException.class, () -> stable.stream("../state.json"));
        }
        assertNull(reopen(123643).select());
        assertNull(reopen(123700).select());
        assertNull(new WebBundleStore(root, "invalid", APP, ORIGIN, 123644).select());
    }

    @Test public void upgradedApkSupersedesOldActiveAndPendingWebBundles() throws Exception {
        stage(2);
        confirm(2);
        stage(3);
        store = new WebBundleStore(root, Base64.getEncoder().encodeToString(pair.getPublic().getEncoded()), APP, ORIGIN, 123647, 4);
        assertNull(store.select());
        assertFalse(store.trialRunning());
        assertFalse(store.newer(verify(manifest(4, zip("assets/main.js")))));
        stage(5);
        confirm(5);
        stage(6);
        try (WebBundleStore.Bundle trial = store.select()) { assertTrue(trial.trial); }
        try (WebBundleStore.Bundle stable = store.select()) { assertEquals(5, stable.release.version); }
    }

    @Test public void failedTrialCannotLoopOrReplay() throws Exception {
        stage(1);
        confirm(1);
        WebBundleStore.Release bad = stage(2);
        try (WebBundleStore.Bundle crashed = store.select()) {
            assertTrue(crashed.trial);
        }
        store = reopen(123644);
        assertFalse(store.newer(bad));
        stage(1);
        try (WebBundleStore.Bundle restored = store.select()) {
            assertEquals(1, restored.release.version);
            assertFalse(restored.trial);
        }
    }

    @Test public void runningTrialBlocksNewerUntilConfirmationOrRollback() throws Exception {
        stage(1);
        confirm(1);
        stage(2);
        byte[] zip = zip("assets/main.js");
        WebBundleStore.Release next = verify(manifest(3, zip));
        try (WebBundleStore.Bundle trial = store.select()) {
            assertFalse(store.newer(next));
            assertFalse(store.stage(next, new ByteArrayInputStream(zip)));
            store.confirm(trial);
            assertFalse(trial.trial);
        }
        assertTrue(store.stage(next, new ByteArrayInputStream(zip)));
        try (WebBundleStore.Bundle crashed = store.select()) {
            assertTrue(crashed.trial);
            stage(4);
            store = reopen(123644);
            assertFalse(store.newer(verify(manifest(4, zip))));
            try (WebBundleStore.Bundle restored = store.select()) {
                assertEquals(2, restored.release.version);
                assertFalse(restored.trial);
            }
            store.confirm(crashed);
            assertTrue(crashed.trial);
        }
        stage(4);
        confirm(4);
    }

    @Test public void activeTrialPreventsPublicationOfAlreadyStartedDownload() throws Exception {
        stage(1);
        confirm(1);
        stage(2);
        byte[] zip = zip("assets/main.js");
        WebBundleStore.Release next = verify(manifest(3, zip));
        WebBundleStore.Bundle[] running = new WebBundleStore.Bundle[1];
        // Deterministic interleaving: the activity starts the trial while the network is reading.
        ByteArrayInputStream incoming = new ByteArrayInputStream(zip) {
            @Override public synchronized int read(byte[] b, int off, int len) {
                if (running[0] == null) running[0] = store.select();
                return super.read(b, off, len);
            }
        };
        assertFalse(store.stage(next, incoming));
        try (WebBundleStore.Bundle trial = running[0]) {
            assertTrue(trial.trial);
            assertEquals(2, trial.release.version);
        }
        try (WebBundleStore.Bundle restored = store.select()) {
            assertEquals(1, restored.release.version);
        }
        assertTrue(store.newer(next));
    }

    @Test public void manualRollbackBlocksPendingAndLateConfirmation() throws Exception {
        stage(1);
        confirm(1);
        stage(2);
        try (WebBundleStore.Bundle trial = store.select()) {
            store.pause(true);
            store.confirm(trial);
            stage(3);
            assertNull(reopen(123644).select());
        }
        store.pause(false);
        try (WebBundleStore.Bundle restored = store.select()) {
            assertEquals(1, restored.release.version);
        }
    }

    @Test public void corruptedDiskRestoresPreviousThenApk() throws Exception {
        WebBundleStore.Release first = stage(1);
        confirm(1);
        byte[] second = zip("assets/main.js");
        // Distinct content even if the two archives have the same ZIP timestamp.
        second = java.util.Arrays.copyOf(second, second.length + 1);
        WebBundleStore.Release next = verify(manifest(2, second));
        store.stage(next, new ByteArrayInputStream(second));
        confirm(2);
        second[1] ^= 1;
        Files.write(new File(root, next.filename()).toPath(), second);
        try (WebBundleStore.Bundle restored = store.select()) {
            assertEquals(1, restored.release.version);
        }
        Files.delete(new File(root, first.filename()).toPath());
        assertNull(store.select());
        Files.write(new File(root, "state.json").toPath(), new byte[] {1});
        assertNull(store.select());
    }

    @Test public void badSignatureWrongTargetsAndLimitsFailClosed() throws Exception {
        byte[] archive = zip("assets/main.js");
        byte[] data = manifest(1, archive).toString().getBytes(StandardCharsets.UTF_8);
        String signature = sign(data);
        data[5] ^= 1;
        assertThrows(IOException.class, () -> store.verify(data, signature));
        for (String key : new String[] {"app", "origin", "kind", "version", "sha256", "bytes"}) {
            assertThrows(IOException.class, () -> verify(manifest(1, archive).put(key, "invalid")));
        }
        for (String key : new String[] {"api", "bridge", "maxApk"}) {
            assertThrows(IOException.class, () -> verify(manifest(1, archive).put(key, 2)));
        }
        assertThrows(IOException.class, () -> verify(manifest(1, archive).put("bytes", WebBundleStore.MAX_BYTES + 1)));
        assertThrows(IOException.class, () -> verify(manifest(0, archive)));
        assertNull(store.select());
    }

    @Test public void interruptedAndTamperedDownloadsAreNeverPublished() throws Exception {
        byte[] zip = zip("assets/main.js");
        WebBundleStore.Release release = verify(manifest(1, zip));
        for (int delta : new int[] {-1, 1}) {
            byte[] bad = java.util.Arrays.copyOf(zip, zip.length + delta);
            assertThrows(IOException.class, () -> store.stage(release, new ByteArrayInputStream(bad)));
        }
        zip[0] ^= 1;
        assertThrows(IOException.class, () -> store.stage(release, new ByteArrayInputStream(zip)));
        assertTrue(store.newer(release));
        assertNull(store.select());
    }

    @Test public void invalidSignedPackagesRejected() throws Exception {
        for (String path : new String[] {"../script", "/root", "assets/other.js", "assets/code.dex", "assets\\bad.js"}) {
            byte[] zip = zip(path);
            assertThrows(IOException.class, () -> store.stage(verify(manifest(1, zip)), new ByteArrayInputStream(zip)));
        }
        assertNull(store.select());
    }

    @Test public void builtShellWhenProvided() throws Exception {
        String path = System.getenv("OVIS_WEB_TEST_DIR");
        org.junit.Assume.assumeNotNull(path);
        File directory = new File(path);
        byte[] data = Files.readAllBytes(new File(directory, "version.json").toPath());
        WebBundleStore.Release release = store.verify(data, sign(data));
        try (java.io.InputStream input = Files.newInputStream(new File(directory, release.filename()).toPath())) {
            store.stage(release, input);
        }
        confirm(release.version);
    }
}
