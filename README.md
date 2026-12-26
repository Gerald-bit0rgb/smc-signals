# SMC Signals

Live Smart Money Concepts signal engine for Binance and Deriv markets. The engine owns signal direction, entry, stop loss, targets, and lifecycle; AI is commentary-only.

## Run locally

Requirements: Node.js 22 or newer.

```sh
npm ci
cp .env.example .env
npm start
```

Open `http://localhost:8080`.

## Chart tools and alerts

- Entry charts support 1m, 5m, 15m, 30m, 1h, 4h, and daily. Daily charts use an aggregated weekly context chart. Historical testing found 1m and 5m signals performed poorly after estimated trading costs.
- Use the vertical tool rail beside either chart to select **Level**, **Trendline**, or **Zone**, then click one or two points on that chart. The rails are available on both charts; drawings are saved locally by market and timeframe, and **Undo** applies to that chart.
- Click the magnet icon to cycle **Off**, **Weak**, and **Strong**. Weak snaps within 12 screen pixels of a candle's open, high, low, or close; Strong always snaps to the nearest of those prices. Off preserves the exact clicked price.
- Toggle the bell on either chart rail before placing a horizontal level to enable price-cross alerts. The website can play a sound/show browser notifications; in the Android app, manual-level alerts can show a native notification while the chart is open.
- The signal outcomes card summarizes target hits, stop-outs, and expired setups from the current pair's available candle replay. Its target rate excludes expired, cancelled-before-target, and open setups; it is not live-account performance.
- The Android app's background service continues checking engine signals for the synced market watchlist. It does not monitor manually drawn levels while the app is backgrounded.
- Browser notifications require permission. On Android, allow notifications for LK_FX in system settings.

## Environment

Copy `.env.example` to `.env`. Provider keys are optional for deterministic chart signals:

- `ANTHROPIC_API_KEY`: written commentary through Claude
- `OPENAI_API_KEY`: written commentary through OpenAI
- `GEMINI_ANALYSIS_API_KEY`: written commentary through Gemini
- `GEMINI_API_KEY`: compatibility fallback for Gemini written commentary
- `GEMINI_DRAWING_API_KEY`: optional chart-drawing selection
- `GEMINI_DRAWING_MODEL`: optional drawing model override
- `AI_MODEL`: optional written-analysis model override
- `AI_HOURLY_LIMIT`: written-analysis request cap per hour, default `60`
- `DRAWING_HOURLY_LIMIT`: drawing-selection request cap per hour, default `30`
- `PORT`: HTTP port, default `8080`

Never commit API keys. A provider key is not a trading credential and does not change engine levels.

## Production container

```sh
docker build -t smc-signals .
docker run --rm -p 8080:8080 \
  -e GEMINI_ANALYSIS_API_KEY= \
  smc-signals
```

Prefer passing secrets through the hosting platform's secret manager. The container exposes `/health` for platform probes.

## Verification

```sh
npm run check
```

The check runs JavaScript syntax validation and the Node test suite. Tests cover signal lifecycle, stop/target quality, AI response safety, drawing-source integrity, and strategy isolation.

## Deployment notes

- The production process is `npm start` or `node server.js`.
- Deploy public TLS termination and a persistent, restart-safe process.
- Keep provider keys server-side only.
- The experimental `htf-zones` strategy is limited to 15m entry / 4h higher timeframes.
- MT5 continues to use Standard rules and does not activate experimental strategies.
- Signals are educational and can lose; no AI provider is authorized to change trade levels.
