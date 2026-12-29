package sh.ovis.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import java.io.IOException;
import org.json.JSONException;
import org.json.JSONObject;
import org.junit.Test;

public class BetaApkTest {
    private static final String ROOT = "https://localhost:18481/android/";
    private static final String SIGNER = "ab".repeat(32);

    @Test public void acceptsLegacyAndBoundedSignedNotes() throws Exception {
        assertEquals("", BetaApk.parse(manifest().toString(), ROOT).notes);
        assertEquals("Changes", BetaApk.parse(manifest().put("notes", "Changes").toString(), ROOT).notes);
        assertThrows(JSONException.class, () -> BetaApk.parse(manifest().put("notes", 3).toString(), ROOT));
        assertThrows(JSONException.class, () -> BetaApk.parse(manifest().put("notes", "x".repeat(1201)).toString(), ROOT));
    }

    private static JSONObject manifest() throws JSONException {
        return new JSONObject().put("format", "ovis-beta-apk-v1").put("packageName", BetaApk.PACKAGE)
            .put("versionCode", 1002).put("versionName", "1.0-preview.2").put("apk", "Ovis-1002.apk")
            .put("signerSha256", SIGNER).put("bytes", 100).put("sha256", "01".repeat(32));
    }

    @Test
    public void rejectsInvalidOrForeignManifests() throws JSONException {
        assertEquals("Ovis-1002.apk", BetaApk.parse(manifest().toString(), ROOT).filename);
        for (String filename : new String[] {"../a.apk", "/a.apk", "https://example.org/a.apk", "%2e.apk", "a.apk?v", "a.zip"}) {
            assertThrows(JSONException.class, () -> BetaApk.parse(manifest().put("apk", filename).toString(), ROOT));
        }
        for (String field : new String[] {"packageName", "versionCode", "format", "sha256", "bytes", "signerSha256", "versionName"}) {
            assertThrows(JSONException.class, () -> BetaApk.parse(manifest().put(field, "???").toString(), ROOT));
        }
        assertThrows(JSONException.class, () -> BetaApk.parse(manifest().put("bytes", BetaApk.MAX_BYTES + 1).toString(), ROOT));
    }

    @Test
    public void checksArchiveAgainstInstalledIdentityAndSignedVersion() throws Exception {
        BetaApk.Release r = BetaApk.parse(manifest().toString(), ROOT);
        String pkg = BetaApk.PACKAGE, version = r.version.name;
        BetaApk.check(r, SIGNER, 1001, pkg, SIGNER, 1002, version, 100);
        assertThrows(IOException.class, () -> BetaApk.check(r, SIGNER, 1002, pkg, SIGNER, 1002, version, 100));
        assertThrows(IOException.class, () -> BetaApk.check(r, SIGNER, 1001, pkg, SIGNER, 1003, version, 100));
        assertThrows(IOException.class, () -> BetaApk.check(r, SIGNER, 1001, pkg, SIGNER, 1002, "2", 100));
        assertThrows(IOException.class, () -> BetaApk.check(r, SIGNER, 1001, pkg, SIGNER, 1002, version, 99));
        assertThrows(IOException.class, () -> BetaApk.check(r, SIGNER, 1001, "other", SIGNER, 1002, version, 100));
        assertThrows(IOException.class, () -> BetaApk.check(r, SIGNER, 1001, pkg, "cd".repeat(32), 1002, version, 100));
        assertThrows(IOException.class, () -> BetaApk.check(r, "cd".repeat(32), 1001, pkg, "cd".repeat(32), 1002, version, 100));
    }
}
