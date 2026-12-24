package com.smc.signals;

/** When a scan result deserves a notification. Plain Java, so it can be tested off the phone. */
final class Rules {
    static boolean isSignal(String status) {
        return "BUY".equals(status) || "SELL".equals(status);
    }

    /**
     * A new BUY or SELL notifies. A signal that stays on does not repeat, and one that drops out
     * and returns within the same entry candle does not either.
     */
    static boolean shouldNotify(String previous, String now, long lastSentMs, long timeMs, long candleMs) {
        return isSignal(now) && !now.equals(previous) && timeMs - lastSentMs >= candleMs;
    }

    static long candleMs(String timeframe) {
        long n = Long.parseLong(timeframe.substring(0, timeframe.length() - 1));
        char unit = timeframe.charAt(timeframe.length() - 1);
        return n * (unit == 'd' ? 86400_000L : unit == 'h' ? 3600_000L : 60_000L);
    }
}
