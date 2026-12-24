package com.smc.signals;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.*;
import java.io.IOException;

/** The SMC Signals screens, packaged in the app. Prices and analysis come from the server. */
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
    }

    /** A screen file from inside the APK, or null to ask the server (everything under /api). */
    private WebResourceResponse packaged(Uri uri) {
        if (!Uri.parse(SITE).getHost().equals(uri.getHost()) || uri.getPath() == null) return null;
        String file, type;
        switch (uri.getPath()) {
            case "/": file = "index.html"; type = "text/html"; break;
            case "/mt5": file = "mt5.html"; type = "text/html"; break;
            case "/app.js": file = "app.js"; type = "text/javascript"; break;
            case "/chart.js": file = "chart.js"; type = "text/javascript"; break;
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
