package sh.ovis.app;

import android.app.Activity;
import android.os.Bundle;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.ScrollView;
import com.getcapacitor.JSObject;
import java.util.Locale;

/** Explicit action from the launcher. No caller-supplied URLs, paths or automatic installation. */
public final class BetaUpdateActivity extends Activity {
    private final boolean zh = "zh".equals(Locale.getDefault().getLanguage());
    private TextView message;
    private Button action;
    private final Runnable refresh = () -> showState(PreviewUpdater.state(this));

    @Override
    public void onCreate(Bundle saved) {
        super.onCreate(saved);
        if (!UpdateTrust.enabled()) {
            finish();
            return;
        }
        setTitle(zh ? "Ovis 测试版更新" : "Ovis Beta updates");
        LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        int padding = Math.round(20 * getResources().getDisplayMetrics().density);
        content.setPadding(padding, padding, padding, padding);
        message = new TextView(this);
        content.addView(message);
        action = new Button(this);
        content.addView(action);
        Button close = new Button(this);
        close.setText(zh ? "关闭" : "Close");
        close.setOnClickListener(view -> finish());
        content.addView(close);
        ScrollView scroll = new ScrollView(this);
        scroll.addView(content);
        setContentView(scroll);
    }

    @Override
    public void onResume() {
        super.onResume();
        if (message != null) refresh.run();
    }

    @Override
    public void onPause() {
        if (message != null) message.removeCallbacks(refresh);
        super.onPause();
    }

    private void check() {
        PreviewUpdater.check(this, ignored -> {});
        refresh.run();
    }

    private void showState(JSObject state) {
        message.removeCallbacks(refresh);
        String phase = state.optString("phase");
        boolean ready = "ready".equals(phase);
        String info = BuildConfig.VERSION_NAME + " (" + BuildConfig.VERSION_CODE + ")";
        if (state.has("latest")) info += (zh ? "\n发布版本 " : "\nLatest release ") + state.optString("latest");
        if (!state.optString("notes").isEmpty()) info += "\n" + state.optString("notes");
        if ("checking".equals(phase) || "downloading".equals(phase) || state.optBoolean("verifying")) {
            String progress = state.optBoolean("verifying") ? (zh ? "正在复验安装包…" : "Verifying package…")
                : state.has("percent") ? (zh ? "正在下载 " : "Downloading ") + state.optInt("percent") + "%"
                : (zh ? "正在检查更新…" : "Checking for updates…");
            message.setText(info);
            action.setText(progress);
            action.setEnabled(false);
            message.postDelayed(refresh, 350);
            return;
        }
        if (ready) {
            info += "\n" + (zh ? "已验证新版本 " : "Verified update ") + state.optString("update");
            if (!getPackageManager().canRequestPackageInstalls()) {
                info += zh ? "\n需要系统允许安装此来源的应用。授权后请返回并再次点安装。" :
                    "\nAllow installs from this app in Android settings, then return and tap Install again.";
            }
        } else if ("latest".equals(phase)) {
            info += zh ? "\n已是最新版本。" : "\nUp to date.";
        } else if ("failed".equals(phase)) {
            info += (zh ? "\n更新失败，当前版本已保留。\n" : "\nUpdate failed. Current version retained.\n") + state.optString("error");
        }
        message.setText(info);
        action.setText(ready ? (zh ? "安装" : "Install") : (zh ? "检查更新" : "Check for updates"));
        action.setEnabled(true);
        action.setOnClickListener(view -> {
            if (ready) {
                PreviewUpdater.install(this, state.optString("candidate"));
                showState(PreviewUpdater.state(this));
            }
            else check();
        });
    }
}
