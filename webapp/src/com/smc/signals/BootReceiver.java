package com.smc.signals;

import android.content.*;

/** Starts checking again after the phone restarts, unless it was stopped. */
public class BootReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context c, Intent i) {
        if (Intent.ACTION_BOOT_COMPLETED.equals(i.getAction()) && SignalService.prefs(c).getBoolean("on", false))
            c.startForegroundService(new Intent(c, SignalService.class));
    }
}
