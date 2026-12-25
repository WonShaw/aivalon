import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { AIConfig } from '../../shared/ai.ts';
import type { ActionSubmission, GameEvent, GameStatus, PlayerInfo, PostgameStatus, Role, Team } from '../../shared/types.ts';

// 游戏记录（含所有身份与私密信息）只由服务端读写，AI 进程无法访问
const DATA_DIR = join(import.meta.dirname, '..', '..', 'data', 'games');

export interface GameRecord {
  id: string;
  createdAt: number;
  status: GameStatus;
  winner?: Team;
  setup: Role[]; // 本局身份配置（早期的记录没有这个字段）
  players: PlayerInfo[];
  roles: Record<number, Role>;
  firstLeader: number;
  sessions: Record<number, string | null>; // 座位 -> Agent SDK session id（只有 AI 座位）
  humanTokens: Record<number, string>; // 座位 -> 人类玩家的凭证
  cursors?: Record<number, number>; // 座位 -> 该 AI 已经看过的最后一个事件序号，答完才更新（早期记录没有）
  submitted?: Record<number, ActionSubmission>; // 投票、出任务牌时已经提交但还没一起公布的结果，继续对局时不用重新问
  earlySeat?: number; // 已经发起提前刺杀的刺客
  postgame?: PostgameStatus;
  ai?: AIConfig; // 开局时选定的模型和推理强度，之后不再改动（早期的记录没有，按默认配置）
  debug?: boolean; // 调试模式（见 GameSummary.debug）
  debugSessions?: string[]; // 调试提问 fork 出来的会话，删除对局时一起删掉
}

export class GameStore {
  constructor(private dir = DATA_DIR) {
    mkdirSync(this.dir, { recursive: true });
  }

  private gameDir(id: string): string {
    return join(this.dir, id);
  }

  saveRecord(record: GameRecord): void {
    mkdirSync(this.gameDir(record.id), { recursive: true });
    // 先写临时文件再改名：写到一半进程被杀掉，也不会留下读不出来的记录
    const file = join(this.gameDir(record.id), 'game.json');
    writeFileSync(`${file}.tmp`, JSON.stringify(record, null, 2));
    renameSync(`${file}.tmp`, file);
  }

  appendEvent(id: string, event: GameEvent): void {
    appendFileSync(join(this.gameDir(id), 'events.jsonl'), JSON.stringify(event) + '\n');
  }

  loadRecord(id: string): GameRecord | null {
    const file = join(this.gameDir(id), 'game.json');
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, 'utf8')) as GameRecord;
  }

  loadEvents(id: string): GameEvent[] {
    const file = join(this.gameDir(id), 'events.jsonl');
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as GameEvent);
  }

  deleteGame(id: string): void {
    const dir = resolve(this.gameDir(id));
    // 只允许删 games 目录下的直接子目录
    if (dirname(dir) !== resolve(this.dir)) throw new Error(`invalid game id: ${id}`);
    rmSync(dir, { recursive: true, force: true });
  }

  listRecords(): GameRecord[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .map((id) => this.loadRecord(id))
      .filter((r): r is GameRecord => r !== null)
      .sort((a, b) => b.createdAt - a.createdAt);
  }
}
