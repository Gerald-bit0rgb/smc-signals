// Session and news filters. They only decide whether a NEW setup may appear (and
// whether the MT5 add-on may enter); they never change a locked setup's levels.

// Local opening hours, so daylight saving is handled by the time zone database.
const SESSIONS = {
  London: ['Europe/London', 7, 16],
  'New York': ['America/New_York', 8, 17],
  Tokyo: ['Asia/Tokyo', 9, 18],
};
const clocks = Object.fromEntries(Object.entries(SESSIONS).map(([name, [timeZone]]) =>
  [name, new Intl.DateTimeFormat('en-US', { timeZone, hour: '2-digit', hourCycle: 'h23' })]));
const isOpen = (name, time) => {
  const hour = Number(clocks[name].format(time * 1000));
  return hour >= SESSIONS[name][1] && hour < SESSIONS[name][2];
};

const NEWS_WINDOW = 30 * 60; // no new setups this long before and after high-impact news
const CALENDAR = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';
const INDEX_CURRENCY = [[/UK 100/i, 'GBP'], [/Japan/i, 'JPY'], [/Australia/i, 'AUD'], [/Swiss/i, 'CHF'],
  [/Germany|France|Netherlands|Euro/i, 'EUR'], [/Hong Kong|China/i, 'CNY']];

// Which currencies' news moves this market. Synthetic indices are random numbers: none.
function currencies(m) {
  if (m.category === 'synthetics') return [];
  if (m.category === 'forex') return m.name.split('/').map((c) => (/^USD[TC]$/.test(c) ? 'USD' : c));
  const local = m.category === 'indices' && INDEX_CURRENCY.find(([name]) => name.test(m.name))?.[1];
  return local ? [local, 'USD'] : ['USD'];
}

// The calendar is this week's only and rate limited, so one copy is shared and kept.
let events = null, nextFetch = 0, loading = null;
export async function loadNews() {
  if (Date.now() >= nextFetch) {
    loading ??= fetch(CALENDAR, { signal: AbortSignal.timeout(8000) })
      .then((res) => { if (!res.ok) throw new Error(`calendar responded ${res.status}`); return res.json(); })
      .then((rows) => {
        events = rows.filter((e) => e.impact === 'High')
          .map((e) => ({ title: e.title, currency: e.country, time: Date.parse(e.date) / 1000 }));
        nextFetch = Date.now() + 3600000;
      })
      .catch((e) => { console.error('News calendar:', e.message); nextFetch = Date.now() + 300000; })
      .finally(() => { loading = null; });
  }
  // Only the first load is waited for; later ones refresh in the background.
  if (!events) await loading;
}

export function marketFilter(market, ltfSec, now = Date.now() / 1000) {
  const own = currencies(market);
  const synthetic = market.category === 'synthetics';
  const names = ['London', 'New York'];
  if (own.some((c) => ['JPY', 'AUD', 'NZD'].includes(c))) names.push('Tokyo');
  // A 4h candle spans whole sessions, so session hours only apply below that.
  const useSessions = !synthetic && ltfSec < 14400;
  const relevant = (events || []).filter((e) => own.includes(e.currency));
  const newsAt = (time) => relevant.find((e) => Math.abs(time - e.time) <= NEWS_WINDOW);
  const open = names.filter((n) => isOpen(n, now));
  const news = newsAt(now);
  const next = relevant.filter((e) => e.time > now).sort((a, b) => a.time - b.time)[0];
  return {
    allows: (time) => (!useSessions || names.some((n) => isOpen(n, time))) && !newsAt(time),
    now: {
      session: {
        filtered: useSessions,
        open: useSessions ? open : [],
        ok: !useSessions || open.length > 0,
        names,
      },
      news: {
        filtered: own.length > 0,
        available: !!events,
        blocking: news ?? null,
        next: next ?? null,
      },
    },
  };
}
