package com.smc.signals;

import android.app.*;
import android.content.*;
import android.net.Uri;
import android.os.*;
import android.util.Log;
import java.io.*;
import java.net.*;
import java.text.SimpleDateFormat;
import java.util.*;
import javax.net.ssl.SSLException;
import org.json.*;

/** Asks the server about the watchlist every minute, also while the app is closed. */
public class SignalService extends Service {
    private static final String TAG = "SMCSignals";
    private static final long EVERY_MS = 60 * 1000;
    private static final String STOP = "com.smc.signals.STOP";
    private volatile Thread worker;
    private volatile String last = "Starting...";
    private PowerManager.WakeLock cpu;

    static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("signals", MODE_PRIVATE);
    }

    @Override public void onCreate() {
        NotificationManager nm = getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel("signals", "New signals", NotificationManager.IMPORTANCE_HIGH));
        nm.createNotificationChannel(new NotificationChannel("watching", "Background checking", NotificationManager.IMPORTANCE_LOW));
        cpu = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "smcsignals:check");
        cpu.acquire();
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        startForeground(1, status(last)); // Android expects this after every start
        if (intent != null && STOP.equals(intent.getAction())) {
            prefs(this).edit().putBoolean("on", false).apply();
            stopSelf();
            return START_NOT_STICKY;
        }
        // Reopening the app must not restart a check that is already running.
        if (worker == null) {
            worker = new Thread(this::loop);
            worker.start();
        }
        return START_STICKY;
    }

    private PendingIntent openApp() {
        return PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), 0);
    }

    private Notification status(String text) {
        PendingIntent stop = PendingIntent.getService(this, 1, new Intent(this, SignalService.class).setAction(STOP), 0);
        return new Notification.Builder(this, "watching")
                .setSmallIcon(R.drawable.bell)
                .setContentTitle("Watching for signals").setContentText(text)
                .setContentIntent(openApp()).setOngoing(true).setOnlyAlertOnce(true)
                .addAction(new Notification.Action.Builder(null, "Stop", stop).build())
                .build();
    }

    private void loop() {
        Thread me = Thread.currentThread();
        while (worker == me) {
            String text;
            try {
                text = check();
            } catch (UnknownHostException e) {
                Log.e(TAG, "Could not resolve signal server host", e);
                text = "DNS lookup failed. Check MTN connection or Private DNS.";
            } catch (SSLException e) {
                Log.e(TAG, "TLS connection to signal server failed", e);
                text = "Secure connection failed. Check device date/time or network.";
            } catch (SocketTimeoutException e) {
                Log.e(TAG, "Timed out contacting signal server", e);
                text = "Server connection timed out. Check connection and retry.";
            } catch (JSONException e) {
                Log.e(TAG, "Signal server returned invalid JSON", e);
                text = "Server returned an invalid response.";
            } catch (IOException e) {
                Log.e(TAG, "Signal server request failed", e);
                text = e.getMessage() != null && e.getMessage().startsWith("HTTP ")
                        ? e.getMessage() : "Network request failed. Check connection and retry.";
            } catch (Exception e) {
                Log.e(TAG, "Unexpected signal check failure", e);
                text = "Signal check failed. Reopen the app and retry.";
            }
            if (worker != me) return;
            String time = new SimpleDateFormat("HH:mm", Locale.US).format(new Date());
            last = time + "  " + text;
            getSystemService(NotificationManager.class).notify(1, status(last));
            try { Thread.sleep(EVERY_MS); } catch (InterruptedException e) { return; }
        }
    }

    private String check() throws IOException, JSONException {
        SharedPreferences p = prefs(this);
        String ids = p.getString("ids", ""), ltf = p.getString("ltf", "15m"), htf = p.getString("htf", "4h");
        String strategy = p.getString("strategy", "standard");
        if (ids.isEmpty()) return "Waiting for the app to load your pairs";
        Uri url = Uri.parse(MainActivity.SITE + "api/scan").buildUpon()
                .appendQueryParameter("ids", ids).appendQueryParameter("ltf", ltf)
                .appendQueryParameter("htf", htf).appendQueryParameter("strategy", strategy).build();
        HttpURLConnection c = (HttpURLConnection) new URL(url.toString()).openConnection();
        c.setConnectTimeout(90000); // a sleeping server can take a minute to wake
        c.setReadTimeout(90000);
        StringBuilder body = new StringBuilder();
        try {
            int status = c.getResponseCode();
            if (status < 200 || status >= 300) throw new IOException("HTTP " + status);
            try (BufferedReader in = new BufferedReader(new InputStreamReader(c.getInputStream(), "UTF-8"))) {
                for (String line; (line = in.readLine()) != null; ) body.append(line);
            }
        } finally {
            c.disconnect();
        }

        JSONArray rows = new JSONArray(body.toString());
        SharedPreferences.Editor edit = p.edit();
        int read = 0;
        for (int i = 0; i < rows.length(); i++) {
            JSONObject row = rows.getJSONObject(i);
            if (row.has("error")) continue;
            read++;
            String id = row.getString("id"), now = row.getString("status");
            String key = id + "|" + ltf + "|" + htf + "|" + strategy;
            long time = System.currentTimeMillis();
            if (Rules.shouldNotify(p.getString("status|" + key, ""), now,
                    p.getLong("sent|" + key + "|" + now, 0), time, Rules.candleMs(ltf))) {
                alert(key, now + " " + row.getString("name"), row.optString("levels", ltf + " signal. Tap to see entry, stop loss and target."));
                edit.putLong("sent|" + key + "|" + now, time);
            }
            edit.putString("status|" + key, now);
        }
        edit.apply();
        return read + " of " + rows.length() + " pairs checked on " + ltf;
    }

    private void alert(String key, String title, String text) {
        getSystemService(NotificationManager.class).notify(key, 2, new Notification.Builder(this, "signals")
                .setSmallIcon(R.drawable.bell)
                .setContentTitle(title).setContentText(text)
                .setContentIntent(openApp()).setAutoCancel(true)
                .build());
    }

    @Override public void onDestroy() {
        if (worker != null) worker.interrupt();
        worker = null;
        cpu.release();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
