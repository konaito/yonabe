import { expect, test } from "bun:test";
import { CHECKPOINT_MS, checkpointDue, type CheckpointInput } from "../lib/checkpoint";

const base: CheckpointInput = { deferred: false, wasActive: false, active: false, now: 1_000_000, savedAt: 1_000_000, seenCodexAuthAt: 5, codexAuthAt: 5 };
const due = (o: Partial<CheckpointInput>) => checkpointDue({ ...base, ...o });

test("ターンが終わった直後と、長いターンの途中に保存する", () => {
  expect(due({})).toBe(false);
  expect(due({ wasActive: true, active: false })).toBe(true);
  expect(due({ active: true, savedAt: base.now - CHECKPOINT_MS + 1 })).toBe(false);
  expect(due({ active: true, savedAt: base.now - CHECKPOINT_MS })).toBe(true);
});

test("Codex のログインが書き換わったら、ターンの外でも保存する", () => {
  expect(due({ codexAuthAt: 6 })).toBe(true);
  // ログインした直後（前は無かった）
  expect(due({ seenCodexAuthAt: null, codexAuthAt: 6 })).toBe(true);
});

test("起動して初めて見た値、ログアウト、古いイメージでは保存しない", () => {
  expect(due({ seenCodexAuthAt: undefined, codexAuthAt: 6 })).toBe(false);
  expect(due({ codexAuthAt: null })).toBe(false);
  expect(due({ codexAuthAt: undefined })).toBe(false);
});

test("保存を後に回している間は、どの理由でも保存しない", () => {
  expect(due({ deferred: true, wasActive: true, active: false })).toBe(false);
  expect(due({ deferred: true, codexAuthAt: 6 })).toBe(false);
});

const savedAt = base.now - 60_000;

test("前の保存より新しいターンの記録があれば、ターンの外でも保存する（#75）", () => {
  expect(due({ savedAt, latestTurnAt: base.now - 30_000 })).toBe(true);
  expect(due({ savedAt, latestTurnAt: base.now })).toBe(true);
  expect(due({ savedAt, latestTurnAt: savedAt })).toBe(false);
  expect(due({ savedAt, latestTurnAt: savedAt - 1 })).toBe(false);
});

test("記録の時刻が先の時刻か数でなければ、保存しない（#75）", () => {
  for (const latestTurnAt of [base.now + 1, Number.NaN, Number.POSITIVE_INFINITY, null, undefined, "1970-01-01T00:16:30.000Z", String(base.now - 1)]) {
    expect([String(latestTurnAt), due({ savedAt, latestTurnAt })]).toEqual([String(latestTurnAt), false]);
  }
});

test("ターンが動いている間と、保存を後に回している間は、記録の時刻では保存しない（#75）", () => {
  expect(due({ savedAt, active: true, latestTurnAt: base.now - 30_000 })).toBe(false);
  expect(due({ savedAt, deferred: true, latestTurnAt: base.now - 30_000 })).toBe(false);
});
