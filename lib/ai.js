// LLM commentary on top of the rule engine. Uses whichever key is configured.
const SYSTEM = `You are a disciplined Smart Money Concepts trading analyst. You receive the output of a rule engine plus recent candles on two time frames. The strategy: highs and lows are where price legs turn. A signal needs a trending higher time frame, an entry time frame pullback into any PD array (order block, breaker, fair value gap, inverse gap, rejection block, or the discount/premium half) on either time frame, and a candle close beyond the last leg high (buy) or low (sell); entry is at that close.
engine.plan, when present, is a locked setup: its entry, stop loss and targets are final. Quote them exactly and never suggest other levels, a moved stop or a different entry. Without a plan there is no trade and you must not give trade levels.
engine.filters shows the trading session and high-impact news; mention them under RISK, and when news is blocking say not to enter now.
Market structure: htf and ltf in the engine each carry trend (the short legs the signals use), majorTrend and legs (major highs and lows labelled HH, HL, LH, LL) and events (major BOS and CHoCH). Read structure from these, in order, and quote the latest labels with their prices. If trend and majorTrend disagree, say the short legs are only a pullback or an early turn and that this weakens the case. An open plan that was entered earlier is not a fresh entry: say so, and say not to chase it.
Do not invent data. Do not promise profit. engine.record counts past setups on these candles only; it is a small sample, so say so if you mention it.
Judge the setup honestly: name the strongest reason for it and the strongest reason against it.
Answer in plain text with exactly these headings, each on its own line followed by 1-3 short sentences:
VERDICT
MARKET STRUCTURE
HIGHER TIME FRAME
ENTRY TIME FRAME
FOR AND AGAINST
TRADE PLAN
INVALIDATION
RISK
In VERDICT start with one of: BUY, SELL, WAIT, NO TRADE. You may be more cautious than the engine, never less. Stay under 260 words.`;

// Only the written analysis calls Gemini (chart drawings come from the rule engine), so any of these will do.
const geminiKey = () => process.env.GEMINI_ANALYSIS_API_KEY || process.env.GEMINI_API_KEY || process.env.GEMINI_DRAWING_API_KEY;

export const aiProvider = () =>
  process.env.ANTHROPIC_API_KEY ? 'Claude' : process.env.OPENAI_API_KEY ? 'OpenAI' : geminiKey() ? 'Gemini' : null;

async function post(url, headers, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error('AI request failed', res.status, (data.error ?? data[0]?.error)?.message);
    if (res.status === 429 || res.status === 503) throw new Error('The AI is busy or over its free limit. Try again in a minute.');
    throw new Error(`The AI provider rejected the request (${res.status}). Check the API key, credit and AI_MODEL.`);
  }
  return data;
}

export async function explain(input) {
  const user = JSON.stringify(input);
  if (process.env.ANTHROPIC_API_KEY) {
    const d = await post('https://api.anthropic.com/v1/messages',
      { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      { model: process.env.AI_MODEL || 'claude-sonnet-5-6', max_tokens: 1500, system: SYSTEM, messages: [{ role: 'user', content: user }] });
    return d.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  }
  // Gemini speaks the same chat format as OpenAI, so both share this call.
  const [url, apiKey, model] = process.env.OPENAI_API_KEY
    ? ['https://api.openai.com/v1/chat/completions', process.env.OPENAI_API_KEY, 'gpt-5-mini']
    : ['https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', geminiKey(), 'gemini-3.5-flash-lite'];
  const d = await post(url,
    { authorization: `Bearer ${apiKey}` },
    { model: process.env.AI_MODEL || model, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: user }] });
  return d.choices[0].message.content;
}
