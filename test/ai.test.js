import { test } from 'node:test';
import assert from 'node:assert/strict';
// Make sure no LLM is configured, so these tests exercise the deterministic path.
for (const k of ['GROQ_API_KEY', 'OPENROUTER_API_KEY', 'GEMINI_API_KEY', 'LLM_PROVIDER']) delete process.env[k];
const { isGrounded, moderate, templateCommentary, commentaryFacts, commentaryFor, templateHighlights, highlightsFor } =
  await import('../src/ai.js');

const base = { overLabel: '3.4', batter: 'Arjun Mehta', bowler: 'Ravi Kumar', legal: true, runs: 0, extras: 0, extraType: null, wicket: false, wicketKind: null };

test('grounding: numbers must come from the facts', () => {
  const facts = { overLabel: '3.4', runs: 4 };
  assert.equal(isGrounded('Four off the over 3.4 bowl.', facts), true);
  assert.equal(isGrounded('6 runs off 3.4!', facts), false);
  assert.equal(isGrounded('Nothing numeric here', facts), true);
  assert.equal(isGrounded('Score 4.0 now', facts), true, 'numbers compare by value');
});

test('template commentary uses only the ball data', () => {
  assert.equal(templateCommentary({ ...base, runs: 4 }), '3.4: FOUR! Arjun Mehta finds the gap off Ravi Kumar.');
  assert.equal(templateCommentary({ ...base, wicket: true, wicketKind: 'bowled' }), '3.4: Ravi Kumar strikes! Arjun Mehta is out (bowled).');
  assert.equal(templateCommentary({ ...base, extraType: 'wide', extras: 1 }), '3.4: wide from Ravi Kumar, one extra.');
  assert.match(templateCommentary({ ...base, runs: 1 }), /1 run for Arjun Mehta/);
});

test('commentary without an LLM falls back to the template, and never blocks', async () => {
  const ball = { ...base, runs: 6, seq: 9, over: 3, ballInOver: 4, legal: true, extras: 0 };
  const text = await commentaryFor(ball);
  assert.equal(text, templateCommentary(commentaryFacts(ball)));
});

test('highlights: three lines from the summary, template path', async () => {
  const facts = {
    battingTeam: 'Mumbai Mavericks', runs: 120, wickets: 4, overs: '20.0',
    topBatter: { name: 'Dev Patel', runs: 44, ballsFaced: 30 },
    topBowler: { name: 'Tanmay Roy', wickets: 2 }, biggestOver: { over: 12, runs: 17 },
  };
  const lines = await highlightsFor(facts);
  assert.equal(lines.length, 3);
  assert.deepEqual(lines, templateHighlights(facts));
  assert.ok(lines.every((l) => isGrounded(l, facts)));
});

test('moderation: rule floor blocks abuse without an LLM', async () => {
  assert.equal((await moderate('you absolute idiot')).allowed, false);
  assert.equal((await moderate('What a shot by Dev!')).allowed, true);
});
