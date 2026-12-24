package com.smc.keepawake;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.*;
import android.provider.Settings;
import android.text.InputType;
import android.widget.*;

public class MainActivity extends Activity {
    private final Handler handler = new Handler();
    private EditText url;
    private TextView status;
    private final Runnable refresh = new Runnable() {
        @Override public void run() {
            boolean on = PingService.prefs(MainActivity.this).getBoolean("on", false);
            String last = PingService.prefs(MainActivity.this).getString("last", "");
            status.setText(on ? "ON. Checks every 5 minutes.\n" + last : "OFF");
            handler.postDelayed(this, 1000);
        }
    };

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        int pad = (int) (20 * getResources().getDisplayMetrics().density);
        box.setPadding(pad, pad, pad, pad);

        TextView label = new TextView(this);
        label.setText("Your Render address");
        box.addView(label);
        url = new EditText(this);
        url.setHint("https://your-app.onrender.com");
        url.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        url.setText(PingService.prefs(this).getString("url", ""));
        box.addView(url);
        button(box, "Start", this::start);
        button(box, "Stop", this::stop);
        button(box, "Open my signals", () -> {
            String a = address();
            if (a != null) startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(a)));
        });
        status = new TextView(this);
        status.setTextSize(18);
        box.addView(status);
        ScrollView scroll = new ScrollView(this);
        scroll.addView(box);
        setContentView(scroll);
    }

    private void button(LinearLayout box, String text, Runnable action) {
        Button b = new Button(this);
        b.setText(text);
        b.setOnClickListener(v -> action.run());
        box.addView(b);
    }

    /** The typed address with https:// added when missing, or null if it is not usable. */
    private String address() {
        String a = url.getText().toString().trim();
        if (!a.isEmpty() && !a.contains("://")) a = "https://" + a;
        if (!a.startsWith("https://") || Uri.parse(a).getHost() == null || !Uri.parse(a).getHost().contains(".")) {
            url.setError("Enter your Render address");
            return null;
        }
        return a;
    }

    private void start() {
        String a = address();
        if (a == null) return;
        url.setText(a);
        PingService.prefs(this).edit().putString("url", a).putBoolean("on", true).putString("last", "Checking...").apply();
        startForegroundService(new Intent(this, PingService.class));
        // Without this, Android cuts the network while the phone is locked and idle.
        if (!getSystemService(PowerManager.class).isIgnoringBatteryOptimizations(getPackageName()))
            startActivity(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                    Uri.parse("package:" + getPackageName())));
    }

    private void stop() {
        PingService.prefs(this).edit().putBoolean("on", false).apply();
        stopService(new Intent(this, PingService.class));
    }

    @Override protected void onResume() { super.onResume(); refresh.run(); }
    @Override protected void onPause() { super.onPause(); handler.removeCallbacks(refresh); }
}
