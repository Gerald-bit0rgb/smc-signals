package com.smc.signals;

import android.app.*;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.PowerManager;
import android.provider.Settings;
import android.webkit.*;
import java.io.IOException;
import org.json.*;

/** The LK_FX screens, packaged in the app. Prices and analysis come from the server. */
public class MainActivity extends Activity {
    static final String SITE = "https://smc-signals-t1iz.onrender.com/";
    private WebView web;
    private final Handler handler = new Handler();
    /** Hands the page's pairs and time frames to the background check. */
    private final Runnable sync = new Runnable() {
        @Override public void run() {
            web.evaluateJavascript("window.smcSignalState ? window.smcSignalState() : null",
                    MainActivity.this::remember);
            handler.postDelayed(this, 2000);
        }
    };

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true); // the watchlist and settings are saved here
        s.setMediaPlaybackRequiresUserGesture(false); // the alert beep
        web.addJavascriptInterface(new ManualAlertBridge(), "SMCSignals");
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setMessage(message)
                        .setPositiveButton("Clear", (dialog, which) -> result.confirm())
                        .setNegativeButton("Cancel", (dialog, which) -> result.cancel())
                        .setOnCancelListener(dialog -> result.cancel())
                        .show();
                return true;
            }
        });
        web.setWebViewClient(new WebViewClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) {
                return packaged(r.getUrl());
            }
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                if (Uri.parse(SITE).getHost().equals(r.getUrl().getHost())) return false;
                openOutside(r.getUrl());
                return true;
            }
        });
        // The MT5 file is downloaded by the phone's browser.
        web.setDownloadListener((url, agent, disposition, type, length) -> openOutside(Uri.parse(url)));
        setContentView(web);
        if (state == null || web.restoreState(state) == null) web.loadUrl(SITE);
        // Without this, Android cuts the network while the phone is locked and idle.
        if (state == null && !getSystemService(PowerManager.class).isIgnoringBatteryOptimizations(getPackageName()))
            startActivity(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                    Uri.parse("package:" + getPackageName())));
    }

    private void remember(String json) {
        try {
            JSONArray a = new JSONArray(json);
            SignalService.prefs(this).edit()
                    .putString("ids", a.getString(0)).putString("ltf", a.getString(1)).putString("htf", a.getString(2))
                    .putString("strategy", a.optString(3, "standard"))
                    .apply();
        } catch (JSONException notLoadedYet) { }
    }

    private final class ManualAlertBridge {
        @JavascriptInterface public void notifyManualAlert(String title, String text) {
            if (title == null || text == null || title.length() > 60 || text.length() > 200) return;
            runOnUiThread(() -> {
                Uri current = Uri.parse(web.getUrl() == null ? "" : web.getUrl());
                if (!"https".equals(current.getScheme()) || !Uri.parse(SITE).getHost().equals(current.getHost())) return;
                NotificationManager manager = getSystemService(NotificationManager.class);
                manager.createNotificationChannel(new NotificationChannel(
                        "signals", "New signals", NotificationManager.IMPORTANCE_HIGH));
                Intent open = new Intent(MainActivity.this, MainActivity.class);
                PendingIntent content = PendingIntent.getActivity(MainActivity.this, 3, open,
                        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
                Notification notification = new Notification.Builder(MainActivity.this, "signals")
                        .setSmallIcon(R.drawable.bell)
                        .setContentTitle(title)
                        .setContentText(text)
                        .setContentIntent(content)
                        .setAutoCancel(true)
                        .build();
                manager.notify((int) (System.currentTimeMillis() & 0x7fffffff), notification);
            });
        }
    }

    @Override protected void onResume() {
        super.onResume();
        // Opening the app turns checking on, also after Stop was pressed.
        SignalService.prefs(this).edit().putBoolean("on", true).apply();
        startForegroundService(new Intent(this, SignalService.class));
        sync.run();
    }

    @Override protected void onPause() {
        super.onPause();
        handler.removeCallbacks(sync);
    }

    /** A screen file from inside the APK, or null to ask the server (everything under /api). */
    private WebResourceResponse packaged(Uri uri) {
        if (!Uri.parse(SITE).getHost().equals(uri.getHost()) || uri.getPath() == null) return null;
        String file, type;
        switch (uri.getPath()) {
            case "/": file = "index.html"; type = "text/html"; break;
            case "/mt5": file = "mt5.html"; type = "text/html"; break;
            case "/app.js": file = "app.js"; type = "text/javascript"; break;
            case "/drawing-sync.js": file = "drawing-sync.js"; type = "text/javascript"; break;
            case "/manual-drawings.js": file = "manual-drawings.js"; type = "text/javascript"; break;
            case "/chart.js": file = "chart.js"; type = "text/javascript"; break;
            case "/art.jpg": file = "art.jpg"; type = "image/jpeg"; break;
            case "/logo.png": file = "logo.png"; type = "image/png"; break;
            case "/style.css": file = "style.css"; type = "text/css"; break;
            default: return null;
        }
        try {
            return new WebResourceResponse(type, "utf-8", getAssets().open(file));
        } catch (IOException e) {
            return null;
        }
    }

    private void openOutside(Uri uri) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (ActivityNotFoundException ignored) { }
    }

    @Override public void onBackPressed() {
        if (web.canGoBack()) web.goBack(); else super.onBackPressed();
    }

    @Override protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        web.saveState(out);
    }
}
