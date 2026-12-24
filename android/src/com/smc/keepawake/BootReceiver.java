package com.smc.keepawake;

import android.content.*;

/** Starts pinging again after the phone restarts, if it was on before. */
public class BootReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context c, Intent i) {
        if (Intent.ACTION_BOOT_COMPLETED.equals(i.getAction()) && PingService.prefs(c).getBoolean("on", false))
            c.startForegroundService(new Intent(c, PingService.class));
    }
}
