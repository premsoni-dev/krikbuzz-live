import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  adjacentBuckets, biggestOver, bucketFor, oversLabel, scorePrediction, summarizeInnings, topBatter, topBowler,
} from '../src/scoring.js';

const ball = (o) => ({ runs: 0, extras: 0, legal: true, wicket: false, wicketKind: null, extraType: null, batter: 'A', bowler: 'X', over: 1, ...o });

test('buckets: 0-5, 6-10, 11+', () => {
  assert.equal(bucketFor(0), '0-5');
  assert.equal(bucketFor(5), '0-5');
  assert.equal(bucketFor(6), '6-10');
  assert.equal(bucketFor(10), '6-10');
  assert.equal(bucketFor(11), '11+');
  assert.equal(bucketFor(24), '11+');
});

test('prediction scoring: 10 for the right bucket, 3 for the next one, 0 otherwise', () => {
  assert.equal(scorePrediction('6-10', '6-10'), 10);
  assert.equal(scorePrediction('0-5', '6-10'), 3);
  assert.equal(scorePrediction('6-10', '11+'), 3);
  assert.equal(scorePrediction('0-5', '11+'), 0);
  assert.equal(scorePrediction('11+', '0-5'), 0);
  assert.equal(scorePrediction('bogus', '0-5'), 0);
});

test('adjacent buckets are the neighbours on the scale', () => {
  assert.deepEqual(adjacentBuckets('0-5'), ['6-10']);
  assert.deepEqual(adjacentBuckets('6-10'), ['0-5', '11+']);
  assert.deepEqual(adjacentBuckets('11+'), ['6-10']);
});

test('overs count legal balls only: wides and no-balls do not advance the over', () => {
  const balls = [
    ball({ legal: true, runs: 1 }),
    ball({ legal: false, extraType: 'wide', extras: 1 }),
    ball({ legal: false, extraType: 'noball', extras: 1, runs: 4 }),
    ball({ legal: true, runs: 0 }),
  ];
  const s = summarizeInnings(balls);
  assert.equal(s.legalBalls, 2);
  assert.equal(s.overs, '0.2');
  assert.equal(s.runs, 1 + 1 + (4 + 1)); // runs include extras
});

test('run rate is runs per over of legal balls, rounded to two places', () => {
  const balls = Array.from({ length: 7 }, () => ball({ runs: 1 })); // 7 runs in 7 legal balls
  const s = summarizeInnings(balls);
  assert.equal(s.overs, '1.1');
  assert.equal(s.runRate, 6); // 7 runs off 7 legal balls = 6 an over
  const s2 = summarizeInnings([ball({ runs: 4 }), ball({ runs: 1 }), ball({ runs: 0 })]);
  assert.equal(s2.runRate, 10); // 5 runs off 3 legal balls = 10 an over
});

test('wickets count, and run rate is 0 before any legal ball', () => {
  assert.equal(summarizeInnings([]).runRate, 0);
  assert.equal(summarizeInnings([ball({ wicket: true, wicketKind: 'bowled' }), ball({ wicket: true })]).wickets, 2);
  assert.equal(oversLabel(0), '0.0');
  assert.equal(oversLabel(120), '20.0');
});

test('top batter sums runs off the bat; ties break alphabetically', () => {
  const balls = [
    ball({ batter: 'Zed', runs: 4 }), ball({ batter: 'Amy', runs: 4 }),
    ball({ batter: 'Amy', runs: 2 }), ball({ batter: 'Zed', runs: 0, extras: 1, extraType: 'wide', legal: false }),
  ];
  assert.deepEqual(topBatter(balls), { name: 'Amy', runs: 6, ballsFaced: 2 });
  assert.equal(topBatter([]), null);
});

test('top bowler: run outs are not credited to the bowler', () => {
  const balls = [
    ball({ bowler: 'P', wicket: true, wicketKind: 'run out' }),
    ball({ bowler: 'Q', wicket: true, wicketKind: 'bowled' }),
    ball({ bowler: 'Q', wicket: true, wicketKind: 'lbw' }),
  ];
  assert.deepEqual(topBowler(balls), { name: 'Q', wickets: 2, runsConceded: 0 });
});

test('biggest over: highest total, earliest over on a tie', () => {
  const balls = [ball({ over: 2, runs: 5 }), ball({ over: 1, runs: 5 }), ball({ over: 3, runs: 1 })];
  assert.deepEqual(biggestOver(balls), { over: 1, runs: 5 });
});
