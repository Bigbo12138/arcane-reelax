import { describe, it, expect } from 'vitest';
import { pickWeeklyGroupForPlayer } from './tournamentScoring.js';

const g = (groupPublicId: number, cnt: number, realCnt: number) => ({ groupPublicId, cnt, realCnt });

describe('pickWeeklyGroupForPlayer', () => {
  it('first player ever gets group 1', () => {
    expect(pickWeeklyGroupForPlayer(false, [])).toBe(1);
    expect(pickWeeklyGroupForPlayer(true, [])).toBe(1);
  });

  it('real player joins the open group with the most real players', () => {
    const counts = [g(1, 10, 0), g(2, 3, 1), g(3, 5, 4)];
    expect(pickWeeklyGroupForPlayer(false, counts)).toBe(3);
  });

  it('real player prefers a real group over an earlier bot-only group with room', () => {
    const counts = [g(1, 2, 0), g(2, 9, 2)];
    expect(pickWeeklyGroupForPlayer(false, counts)).toBe(2);
  });

  it('real player opens a fresh group instead of joining bot-only groups (旧机制会误入 1 组)', () => {
    const counts = [g(1, 4, 0), g(2, 10, 0)];
    expect(pickWeeklyGroupForPlayer(false, counts)).toBe(3);
  });

  it('real player skips full groups even if they contain real players', () => {
    const counts = [g(1, 10, 10), g(2, 3, 1)];
    expect(pickWeeklyGroupForPlayer(false, counts)).toBe(2);
  });

  it('bot fills the real-player group with room first (真人不足就塞人机)', () => {
    const counts = [g(1, 10, 0), g(2, 3, 0), g(3, 1, 1)];
    expect(pickWeeklyGroupForPlayer(true, counts)).toBe(3);
  });

  it('bot fills a real-player group instead of opening a fresh one (真人不足补位)', () => {
    const counts = [g(1, 10, 0), g(2, 2, 2)];
    expect(pickWeeklyGroupForPlayer(true, counts)).toBe(2);
  });

  it('bot prefers the real-player group with the most real players', () => {
    const counts = [g(1, 2, 1), g(2, 5, 4)];
    expect(pickWeeklyGroupForPlayer(true, counts)).toBe(2);
  });

  it('bot joins a pure-bot group when no real-player group has room', () => {
    const counts = [g(1, 10, 10), g(2, 3, 0)];
    expect(pickWeeklyGroupForPlayer(true, counts)).toBe(2);
  });

  it('all groups full → new group after the last', () => {
    const counts = [g(1, 10, 10), g(2, 10, 0)];
    expect(pickWeeklyGroupForPlayer(false, counts)).toBe(3);
    expect(pickWeeklyGroupForPlayer(true, counts)).toBe(3);
  });

  it('tie on real count prefers the smaller group id', () => {
    const counts = [g(5, 2, 2), g(2, 2, 2)];
    expect(pickWeeklyGroupForPlayer(false, counts)).toBe(2);
  });

  it('existing assignments are never recomputed by this helper (caller returns early)', () => {
    // 已有分组的玩家由 assignWeeklyTournamentGroupTx 的 existing 检查直接返回，
    // 这里验证 helper 对同一输入是纯函数、无副作用。
    const counts = [g(1, 5, 3)];
    const before = JSON.stringify(counts);
    pickWeeklyGroupForPlayer(false, counts);
    pickWeeklyGroupForPlayer(true, counts);
    expect(JSON.stringify(counts)).toBe(before);
  });
});