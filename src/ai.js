// All AI features live here: the LLM client, commentary, moderation and highlights.
//
// Two rules apply everywhere:
//  1. The LLM only ever sees facts we computed from stored data.
//  2. Any number in an LLM reply must appear in those facts. If it does not, we discard the
//     reply and use the deterministic template instead. Templates are always available, so
//     the feed and the chat never depend on the model being up.

const PROVIDERS = {
  groq: { baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.1-8b-instant', keyEnv: 'GROQ_API_KEY' },
  openrouter: {
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'meta-llama/llama-3.1-8b-instruct',
    keyEnv: 'OPENROUTER_API_KEY',
  },
  gemini: {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-2.0-flash',
    keyEnv: 'GEMINI_API_KEY',
  },
};

export function llmConfig() {
  const name =
    process.env.LLM_PROVIDER || Object.keys(PROVIDERS).find((p) => process.env[PROVIDERS[p].keyEnv]);
  const preset = PROVIDERS[name];
  if (!preset) return null;
  const apiKey = process.env[preset.keyEnv];
  if (!apiKey) return null;
  return {
    baseUrl: process.env.LLM_BASE_URL || preset.baseUrl,
    model: process.env.LLM_MODEL || preset.model,
    apiKey,
  };
}

export const llmEnabled = () => llmConfig() !== null;

// Returns the model's text, or null on any failure. Callers must handle null.
export async function llmChat({ system, user, maxTokens = 80, timeoutMs = 3000 }) {
  const cfg = llmConfig();
  if (!cfg) return null;
  try {
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0.2,
        max_tokens: maxTokens,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    return data.choices?.[0]?.message?.content?.trim() || null;
  } catch (err) {
    console.warn('[ai] LLM unavailable, using template:', err.message);
    return null;
  }
}

// ---- Grounding ------------------------------------------------------------------------

const NUMBER_RE = /\d+(?:\.\d+)?/g;
const numbersIn = (s) => new Set((String(s).match(NUMBER_RE) ?? []).map((n) => String(Number(n))));

// True only if every number in `text` also appears in the facts object.
export function isGrounded(text, facts) {
  const allowed = numbersIn(JSON.stringify(facts));
  for (const n of numbersIn(text)) if (!allowed.has(n)) return false;
  return true;
}

// ---- Commentary (one line per ball, from ball data only) -----------------------------

const COMMENTARY_SYSTEM =
  'You are a cricket commentator. Write exactly one vivid line (max 22 words) about the delivery in the JSON. ' +
  'Use only the names and numbers given in the JSON. Do not add facts. Reply with the line only.';

export function commentaryFacts(ball) {
  return {
    overLabel: ball.overLabel,
    batter: ball.batter,
    bowler: ball.bowler,
    legal: ball.legal,
    runs: ball.runs,
    extras: ball.extras,
    extraType: ball.extraType,
    wicket: ball.wicket,
    wicketKind: ball.wicketKind,
  };
}

export function templateCommentary(f) {
  const pos = f.overLabel;
  if (f.wicket) return `${pos}: ${f.bowler} strikes! ${f.batter} is out (${f.wicketKind}).`;
  if (f.extraType === 'wide') return `${pos}: wide from ${f.bowler}, one extra.`;
  if (f.extraType === 'noball') return `${pos}: no-ball from ${f.bowler}; ${f.runs} off the bat for ${f.batter}.`;
  if (f.runs === 4) return `${pos}: FOUR! ${f.batter} finds the gap off ${f.bowler}.`;
  if (f.runs === 6) return `${pos}: SIX! ${f.batter} clears the rope off ${f.bowler}.`;
  if (f.runs === 0) return `${pos}: dot ball, ${f.bowler} keeps ${f.batter} quiet.`;
  return `${pos}: ${f.runs} run${f.runs === 1 ? '' : 's'} for ${f.batter} off ${f.bowler}.`;
}

export async function commentaryFor(ball) {
  const facts = commentaryFacts(ball);
  const fallback = templateCommentary(facts);
  const text = await llmChat({
    system: COMMENTARY_SYSTEM,
    user: JSON.stringify(facts),
    maxTokens: 60,
    timeoutMs: 2500,
  });
  if (text && text.length <= 200 && isGrounded(text, facts)) return text;
  return fallback;
}

// ---- Innings highlights (3 lines) -----------------------------------------------------

export function templateHighlights(s) {
  const lines = [];
  lines.push(`${s.battingTeam} finished on ${s.runs}/${s.wickets} in ${s.overs} overs.`);
  if (s.topBatter) lines.push(`Top scorer: ${s.topBatter.name} with ${s.topBatter.runs} runs off ${s.topBatter.ballsFaced} balls.`);
  if (s.topBowler) {
    lines.push(
      `${s.topBowler.name} took ${s.topBowler.wickets} wicket${s.topBowler.wickets === 1 ? '' : 's'}; ` +
        `the biggest over was over ${s.biggestOver?.over ?? 0} with ${s.biggestOver?.runs ?? 0} runs.`,
    );
  }
  return lines.slice(0, 3);
}

export async function highlightsFor(summaryFacts) {
  const fallback = templateHighlights(summaryFacts);
  const text = await llmChat({
    system:
      'You summarise a cricket innings. Write exactly three short highlight lines, one per line, ' +
      'using only the facts in the JSON and only the numbers in it.',
    user: JSON.stringify(summaryFacts),
    maxTokens: 150,
    timeoutMs: 4000,
  });
  if (!text) return fallback;
  const lines = text.split('\n').map((l) => l.replace(/^[-*\d.)\s]+/, '').trim()).filter(Boolean);
  if (lines.length === 3 && isGrounded(lines.join(' '), summaryFacts)) return lines;
  return fallback;
}

// ---- Moderation -----------------------------------------------------------------------

// Rule floor: these always block, whether or not an LLM is configured.
const BLOCK_RULES = [
  /\bidiot\b/i,
  /\bmoron\b/i,
  /\bkill yourself\b/i,
  /\bmadarchod\b/i,
  /\bbhenchod\b/i,
  /\bchutiya\b/i,
];

const MODERATION_SYSTEM =
  'You moderate a cricket fan chat. Reply with exactly one word: BLOCK if the message is abusive, ' +
  'harassing, hateful, threatening, sexual or spam; otherwise ALLOW.';

// If the LLM is down we fail open on the LLM check, but the rule floor still applies.
export async function moderate(text) {
  if (BLOCK_RULES.some((re) => re.test(text))) {
    return { allowed: false, reason: 'Message contains abusive language.' };
  }
  const verdict = await llmChat({ system: MODERATION_SYSTEM, user: text, maxTokens: 3, timeoutMs: 2000 });
  if (verdict && /^BLOCK/i.test(verdict)) {
    return { allowed: false, reason: 'Message breaks the chat rules: abuse, harassment, spam or threats.' };
  }
  return { allowed: true };
}
