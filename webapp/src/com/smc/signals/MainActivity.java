package com.smc.signals;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.*;

/** The SMC Signals website, full screen. */
public class MainActivity extends Activity {
    static final String SITE = "https://smc-signals-t1iz.onrender.com/";
    private WebView web;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true); // the watchlist and settings are saved here
        s.setMediaPlaybackRequiresUserGesture(false); // the alert beep
        web.setWebChromeClient(new WebChromeClient());
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                if (Uri.parse(SITE).getHost().equals(r.getUrl().getHost())) return false;
                openOutside(r.getUrl());
                return true;
            }
            @Override public void onReceivedError(WebView v, WebResourceRequest r, WebResourceError e) {
                if (r.isForMainFrame()) offline(r.getUrl().toString(), e.getDescription().toString());
            }
        });
        // The MT5 file is downloaded by the phone's browser.
        web.setDownloadListener((url, agent, disposition, type, length) -> openOutside(Uri.parse(url)));
        setContentView(web);
        if (state == null || web.restoreState(state) == null) web.loadUrl(SITE);
    }

    private void openOutside(Uri uri) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (ActivityNotFoundException ignored) { }
    }

    private void offline(String url, String reason) {
        if (isFinishing()) return;
        new AlertDialog.Builder(this)
                .setTitle("Could not load SMC Signals")
                .setMessage("Check your internet connection. The server can take a minute to wake up.\n\n" + reason)
                .setCancelable(false)
                .setPositiveButton("Try again", (d, w) -> web.loadUrl(url))
                .setNegativeButton("Close", (d, w) -> finish())
                .show();
    }

    @Override public void onBackPressed() {
        if (web.canGoBack()) web.goBack(); else super.onBackPressed();
    }

    @Override protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        web.saveState(out);
    }
}
