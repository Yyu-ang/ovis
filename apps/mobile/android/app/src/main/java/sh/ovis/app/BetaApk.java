package sh.ovis.app;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.os.Build;
import java.io.File;
import java.io.IOException;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Locale;
import org.json.JSONException;
import org.json.JSONObject;

/** The private channel authenticates a small manifest before considering any APK URL. */
final class BetaApk {
    static final String PACKAGE = "sh.ovis.app.webai38";
    static final long MAX_BYTES = 256L * 1024 * 1024;

    private BetaApk() {}

    static final class Release {
        final PreviewUpdater.Release version;
        final String filename;
        final String signer;
        final long bytes;
        final String notes;

        Release(PreviewUpdater.Release version, String filename, String signer, long bytes, String notes) {
            this.notes = notes;
            this.version = version;
            this.filename = filename;
            this.signer = signer;
            this.bytes = bytes;
        }
    }

    static Release parse(String raw, String feed) throws JSONException {
        JSONObject body = new JSONObject(raw);
        String file = body.getString("apk");
        String signer = body.getString("signerSha256");
        long bytes = body.getLong("bytes");
        if (!"ovis-beta-apk-v1".equals(body.getString("format")) || !PACKAGE.equals(body.getString("packageName"))
                || !(body.get("versionCode") instanceof Integer) || body.getInt("versionCode") < 1
                || !(body.get("bytes") instanceof Integer) || bytes < 1 || bytes > MAX_BYTES
                || !file.matches("[a-zA-Z0-9_-][a-zA-Z0-9._-]*[.]apk")
                || !signer.matches("[a-f0-9]{64}") || !body.getString("versionName").matches("[a-zA-Z0-9._+-]{1,100}")) {
            throw new JSONException("Invalid private Beta APK manifest");
        }
        if (body.has("notes") && (!(body.get("notes") instanceof String) || body.getString("notes").length() > 1200))
            throw new JSONException("Invalid update notes");
        return new Release(PreviewUpdater.parse(raw, feed), file, signer, bytes, body.optString("notes", ""));
    }

    static String hex(byte[] bytes) {
        StringBuilder result = new StringBuilder();
        for (byte b : bytes) result.append(String.format(Locale.ROOT, "%02x", b));
        return result.toString();
    }

    @SuppressWarnings("deprecation")
    private static String signer(PackageInfo info) throws IOException {
        Signature[] signatures;
        if (Build.VERSION.SDK_INT >= 28) {
            signatures = info.signingInfo == null ? null : info.signingInfo.getApkContentsSigners();
        } else {
            signatures = info.signatures;
        }
        if (signatures == null || signatures.length != 1) throw new IOException("Expected one APK signer");
        try {
            return hex(MessageDigest.getInstance("SHA-256").digest(signatures[0].toByteArray()));
        } catch (NoSuchAlgorithmException e) {
            throw new IOException(e);
        }
    }

    static void check(Release release, String currentSigner, long currentVersion,
                      String name, String signer, long code, String version, long size) throws IOException {
        if (!PACKAGE.equals(name)) throw new IOException("Unexpected APK package");
        if (!release.signer.equals(currentSigner) || !currentSigner.equals(signer)) throw new IOException("Unexpected APK signer");
        if (code <= currentVersion || code != release.version.code || !release.version.name.equals(version)) {
            throw new IOException("Unexpected APK version");
        }
        if (size != release.bytes) throw new IOException("Unexpected APK size");
    }

    @SuppressWarnings("deprecation")
    static void verify(Context context, File archive, Release release) throws IOException {
        PackageManager pm = context.getPackageManager();
        int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        try {
            PackageInfo current = pm.getPackageInfo(context.getPackageName(), flags);
            PackageInfo candidate = pm.getPackageArchiveInfo(archive.getAbsolutePath(), flags);
            if (!PACKAGE.equals(current.packageName) || candidate == null) throw new IOException("Unrecognized APK");
            check(release, signer(current), code(current), candidate.packageName, signer(candidate),
                code(candidate), candidate.versionName, archive.length());
        } catch (PackageManager.NameNotFoundException e) {
            throw new IOException("Installed app unavailable", e);
        }
    }

    @SuppressWarnings("deprecation")
    private static long code(PackageInfo info) {
        return Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
    }
}
