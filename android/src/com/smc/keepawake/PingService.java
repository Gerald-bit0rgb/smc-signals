package com.smc.keepawake;

import android.app.*;
import android.content.*;
import android.net.wifi.WifiManager;
import android.os.*;
import java.net.*;
import java.text.SimpleDateFormat;
import java.util.*;

/** Opens the saved address every 5 minutes, with a notification so Android keeps it running. */
public class PingService extends Service {
    static final long EVERY_MS = 5 * 60 * 1000; // Render's free plan sleeps after 15 idle minutes
    private volatile Thread worker;
    private PowerManager.WakeLock cpu;
    private WifiManager.WifiLock wifi;

    static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("keepawake", MODE_PRIVATE);
    }

    @Override public void onCreate() {
        NotificationManager nm = getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel("ping", "Keep awake", NotificationManager.IMPORTANCE_LOW));
        startForeground(1, note("Starting..."));
        cpu = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "keepawake:cpu");
        cpu.acquire();
        wifi = ((WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE))
                .createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "keepawake:wifi");
        wifi.acquire();
    }

    private Notification note(String text) {
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), 0);
        return new Notification.Builder(this, "ping")
                .setSmallIcon(android.R.drawable.ic_popup_sync)
                .setContentTitle("SMC Keep Awake").setContentText(text)
                .setContentIntent(open).setOngoing(true).build();
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (worker != null) worker.interrupt();
        worker = new Thread(this::loop);
        worker.start();
        return START_STICKY;
    }

    private void loop() {
        Thread me = Thread.currentThread();
        while (worker == me) {
            String result = ping(prefs(this).getString("url", ""));
            if (worker != me) return;
            String line = new SimpleDateFormat("HH:mm", Locale.US).format(new Date()) + "  " + result;
            prefs(this).edit().putString("last", line).apply();
            getSystemService(NotificationManager.class).notify(1, note(line));
            try { Thread.sleep(EVERY_MS); } catch (InterruptedException e) { return; }
        }
    }

    static String ping(String address) {
        try {
            HttpURLConnection c = (HttpURLConnection) new URL(address).openConnection();
            c.setConnectTimeout(90000); // a sleeping server can take a minute to wake
            c.setReadTimeout(90000);
            c.setUseCaches(false);
            int code = c.getResponseCode();
            c.disconnect();
            return code < 400 ? "Server is awake" : "Server answered with error " + code;
        } catch (Exception e) {
            return "Could not reach the server";
        }
    }

    @Override public void onDestroy() {
        if (worker != null) worker.interrupt();
        worker = null;
        cpu.release();
        wifi.release();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
