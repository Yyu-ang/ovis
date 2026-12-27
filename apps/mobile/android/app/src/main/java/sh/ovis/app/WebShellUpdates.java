package sh.ovis.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ShortcutInfo;
import android.content.pm.ShortcutManager;
import android.widget.Toast;
import android.os.SystemClock;
import android.util.Log;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import javax.net.ssl.HttpsURLConnection;

/** Only a private Preview with a compiled verification key may fetch shell assets. */
final class WebShellUpdates {
    private static WebBundleStore instance;
    private static long retryAfter;
    private static boolean checking;

    private WebShellUpdates() {}

    static synchronized WebBundleStore store(Context context) {
        if (!BuildConfig.SHELL_BUNDLED || !UpdateTrust.enabled()) return null;
        if (instance == null) instance = new WebBundleStore(new File(context.getNoBackupFilesDir(), "ovis-web"),
            BuildConfig.OVIS_UPDATE_PUBLIC_KEY, BuildConfig.APPLICATION_ID, BuildConfig.APP_ORIGIN, BuildConfig.VERSION_CODE, BuildConfig.BUNDLED_WEB_VERSION);
        return instance;
    }

    private static final String ACTION = BuildConfig.APPLICATION_ID + ".WEB_UPDATES";
    private static boolean installed;

    static boolean requested(Intent intent) {
        if (intent == null || !ACTION.equals(intent.getAction()) || !UpdateTrust.enabled() || !BuildConfig.SHELL_BUNDLED) return false;
        intent.setAction(Intent.ACTION_MAIN);
        return true;
    }

    // Android's launcher can still open these controls when the web UI itself cannot render.
    static void start(Activity activity, Runnable restart) {
        if (store(activity) == null) return;
        if (!installed) {
            try {
                ShortcutManager manager = activity.getSystemService(ShortcutManager.class);
                ShortcutInfo shortcut = new ShortcutInfo.Builder(activity, "ovis-web-updates")
                    .setShortLabel("Web updates")
                    .setIntent(new Intent(activity, MainActivity.class).setAction(ACTION))
                    .build();
                installed = manager.addDynamicShortcuts(Collections.singletonList(shortcut));
            } catch (RuntimeException unavailable) {
                Log.w("OvisWeb", "Launcher shortcut unavailable");
            }
        }
        if (requested(activity.getIntent())) manage(activity, restart);
        else check(activity, false);
    }

    static void manage(Activity activity, Runnable restart) {
        WebBundleStore store = store(activity);
        if (store == null || activity.isFinishing() || activity.isDestroyed()) return;
        try {
            boolean paused = store.paused();
            AlertDialog.Builder dialog = new AlertDialog.Builder(activity)
                .setTitle("Web updates")
                .setMessage(paused ? "Using the built-in APK shell. Resume signed web updates and restart Ovis?"
                    : "Check for signed web assets for the next launch, or restart with the built-in APK shell and pause web updates. Save your work before restarting.")
                .setNegativeButton(android.R.string.cancel, null)
                .setPositiveButton(paused ? "Resume and restart" : "Roll back and pause", (d, which) -> {
                    try {
                        store.pause(!paused);
                        Log.i("OvisWeb", paused ? "Resuming signed updates" : "Using the APK shell. Web updates paused");
                        restart.run();
                    } catch (IOException failure) {
                        Toast.makeText(activity, "Could not change web updates", Toast.LENGTH_LONG).show();
                    }
                });
            if (!paused) dialog.setNeutralButton("Check now", (d, which) -> check(activity, true));
            dialog.show();
        } catch (IOException failure) {
            Toast.makeText(activity, "Web update state unavailable. Using the built-in shell.", Toast.LENGTH_LONG).show();
        }
    }

    private static synchronized void check(Context context, boolean manual) {
        WebBundleStore store = store(context);
        if (store == null || (!manual && SystemClock.elapsedRealtime() < retryAfter)) return;
        Context app = context.getApplicationContext();
        if (checking) {
            if (manual) Toast.makeText(app, "Already checking for web updates", Toast.LENGTH_SHORT).show();
            return;
        }
        checking = true;
        new Thread(() -> {
            String message = "Web update unavailable or rejected";
            boolean success = false;
            try {
                if (store.paused()) return;
                if (store.trialRunning()) {
                    message = "Web update deferred until startup completes";
                    return;
                }
                byte[] manifest = UpdateTrust.fetch("web/version.json", WebBundleStore.MAX_MANIFEST);
                String signature = new String(UpdateTrust.fetch("web/version.json.sig", 256), StandardCharsets.US_ASCII);
                WebBundleStore.Release release = store.verify(manifest, signature);
                if (store.newer(release)) {
                    HttpsURLConnection connection = UpdateTrust.open("web/" + release.filename());
                    try (InputStream input = connection.getInputStream()) {
                        if (!store.stage(release, input)) {
                            message = "Web update deferred until startup completes";
                            return;
                        }
                    }
                    finally { connection.disconnect(); }
                    if (store.paused()) return;
                    message = "Staged web release " + release.version + " for next launch";
                    Log.i("OvisWeb", message);
                } else if (store.trialRunning()) {
                    message = "Web update deferred until startup completes";
                    return;
                } else message = "No newer compatible web release";
                success = true;
            } catch (IOException | RuntimeException failure) {
                Log.w("OvisWeb", "Update unavailable or rejected. Keeping the local shell.");
            } finally {
                if (manual) {
                    String status = message;
                    new android.os.Handler(app.getMainLooper()).post(() -> Toast.makeText(app, status, Toast.LENGTH_LONG).show());
                }
                synchronized (WebShellUpdates.class) {
                    retryAfter = SystemClock.elapsedRealtime() + (success ? 30 : 1) * 60_000L;
                    checking = false;
                }
            }
        }, "ovis-web-update").start();
    }
}
