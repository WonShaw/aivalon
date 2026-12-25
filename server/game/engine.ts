import { EventEmitter } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { DEFAULT_AI_CONFIG } from '../../shared/ai.ts';
import { AI_AVATARS, defaultHumanAvatar } from '../../shared/avatars.ts';
import { ROLE_NAME } from '../../shared/types.ts';
import type {
  ActionSubmission,
  ActionType,
  CreateGameRequest,
  GameEvent,
  GameEventBody,
  GameSummary,
  HumanRequest,
  PlayerInfo,
  PostgameStatus,
  Role,
  StreamMessage,
  Team,
  Visibility,
} from '../../shared/types.ts';
import { AIPlayer, askDebug, type ActResult } from '../ai/player.ts';
import { AI_NAMES } from '../ai/names.ts';
import {
  actionInstruction,
  invalidInstruction,
  renderEvent,
  sanitizeSpeech,
  type ActionContext,
} from '../ai/prompts.ts';
import { STANDARD_SETUP, buildSetup, setupOptionsOf, teamSizes } from '../../shared/setup.ts';
import {
  MAX_ATTEMPTS,
  assignRoles,
  failsRequired,
  isEvil,
  knowledgeFor,
  nextSeat,
  seatsFrom,
  shuffle,
} from './rules.ts';
import type { GameRecord, GameStore } from './store.ts';

const PUBLIC: Visibility = { kind: 'public' };
const SPECTATOR: Visibility = { kind: 'spectator' };
const only = (seat: number): Visibility => ({ kind: 'players', seats: [seat] });

const MAX_SPEECH_CHARS = 800;
const MAX_INVALID_RETRIES = 2; // AI 提交不合法时最多再问几次
const MAX_CALL_RETRIES = 3; // 调用出错（网络、限流等）时最多重试几次
// 有人类玩家时，任务结算至少等这么久，避免从结果出来的快慢推断队伍里有没有邪恶方
const MISSION_MIN_MS = Number(process.env.AIVALON_MISSION_MIN_MS ?? 8000);
const MISSION_JITTER_MS = MISSION_MIN_MS / 2;
// 不属于主流程的事件（思考、调用统计、调试问答），继续对局时重走流程用不到
const SIDE_EVENTS = new Set<GameEvent['type']>(['thought', 'ai_usage', 'ai_error', 'debug_ask', 'debug_answer']);

class GameAborted extends Error {}
class EarlyAssassination extends Error {} // 刺客发起了提前刺杀，当前的组队和任务作废

type Validator = (o: ActionSubmission) => string | null;

interface PendingHuman {
  request: HumanRequest;
  validate: Validator;
  resolve: (o: ActionSubmission) => void;
  reject: (e: Error) => void;
}

export class Game {
  readonly bus = new EventEmitter();
  readonly events: GameEvent[] = [];
  private readonly ais: Record<number, AIPlayer> = {};
  private readonly cursors: Record<number, number> = {};
  private readonly acting = new Map<number, ActionType>();
  private readonly pendingHumans = new Map<number, PendingHuman>();
  private abortController = new AbortController(); // 当前阶段（对局 / 赛后交流）的中止信号
  private phase: 'play' | 'assassination' | 'over' = 'play';
  private earlySeat: number | null = null; // 发起提前刺杀的刺客
  private readonly inflight = new Set<Promise<ActionSubmission>>(); // 还没结束的询问
  private paused = false; // 调试模式下的暂停
  private readonly resumeWaiters = new Set<() => void>(); // 暂停期间等着发起调用的 AI
  // 调试提问：每个 AI 当前的调试会话，以及 fork 时它在游戏里已经调用过几次（之后又行动过就重新 fork）
  private readonly debugThreads: Record<number, { sessionId: string; calls: number }> = {};
  private readonly debugPending = new Set<number>(); // 正在回答调试提问的 AI
  // 继续对局时，中断前主流程产生的事件按顺序排在这里：主流程从头重走一遍，走到的步骤直接用记录里的结果，
  // 不重新询问，也不重复记录；用完就到了断点，接着往下打
  private replay: GameEvent[] = [];
  private resumedAt = -1; // 继续对局那一刻的事件数

  // 调用前需要先用 validateSetup 校验配置；人类的身份偏好无法满足时抛出错误
  static create(store: GameStore, req: CreateGameRequest): Game {
    const setup = buildSetup(setupOptionsOf(req.setup));
    const n = setup.length;
    const { humans: humanRoles, rest } = assignRoles(setup, req.humans.map((h) => h.role));
    const humanSeats = shuffle(seatsFrom(1, n)).slice(0, req.humans.length);
    // 和人类重名的 AI 名字这局不用，避免桌上出现两个同名玩家
    const humanNames = new Set(req.humans.map((h) => h.name));
    const aiNames = shuffle(AI_NAMES.filter((name) => !humanNames.has(name)));
    const aiRoles = shuffle(rest);

    const players: PlayerInfo[] = [];
    const roles: Record<number, Role> = {};
    const humanTokens: Record<number, string> = {};
    let a = 0;
    for (const seat of seatsFrom(1, n)) {
      const h = humanSeats.indexOf(seat);
      if (h >= 0) {
        players.push({ seat, name: req.humans[h].name, kind: 'human', avatar: req.humans[h].avatar ?? defaultHumanAvatar(h) });
        roles[seat] = humanRoles[h];
        humanTokens[seat] = randomBytes(16).toString('hex');
      } else {
        players.push({ seat, name: aiNames[a], kind: 'ai', avatar: AI_AVATARS[aiNames[a]] });
        roles[seat] = aiRoles[a];
        a++;
      }
    }

    const record: GameRecord = {
      id: new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '') + '-' + randomUUID().slice(0, 6),
      createdAt: Date.now(),
      status: 'running',
      setup,
      players,
      roles,
      firstLeader: 1 + Math.floor(Math.random() * n),
      sessions: Object.fromEntries(players.filter((p) => p.kind === 'ai').map((p) => [p.seat, null])),
      cursors: Object.fromEntries(players.filter((p) => p.kind === 'ai').map((p) => [p.seat, 0])),
      humanTokens,
      ai: req.ai ?? DEFAULT_AI_CONFIG,
    };
    store.saveRecord(record);
    return new Game(record, store);
  }

  // 从磁盘恢复一局（例如服务重启后回看、开启赛后交流）。早期记录没有保存 AI 看到哪里，就当作都看过了
  static load(store: GameStore, id: string): Game | null {
    const record = store.loadRecord(id);
    if (!record) return null;
    record.humanTokens ??= {};
    record.setup ??= STANDARD_SETUP;
    const game = new Game(record, store);
    game.events.push(...store.loadEvents(id));
    for (const seat of Object.keys(game.ais).map(Number)) {
      game.cursors[seat] = record.cursors?.[seat] ?? game.events.length;
    }
    return game;
  }

  // 进程重启后收尾：没打完的对局标记为中断，等玩家来继续（resume）；没跑完的赛后交流补上结束事件并标记为结束
  static recoverInterrupted(store: GameStore): void {
    for (const record of store.listRecords()) {
      if (record.status === 'running') {
        record.status = 'interrupted';
        store.saveRecord(record);
      }
      if (record.postgame === 'running') {
        record.postgame = 'done';
        store.saveRecord(record);
        // 补上结束事件，时间线才完整。事件文件损坏（比如崩溃时写坏了最后一行）时跳过，不影响服务启动和这局的删除
        try {
          const seq = store.loadEvents(record.id).length + 1;
          store.appendEvent(record.id, { type: 'postgame_end', seq, ts: Date.now(), visibility: PUBLIC });
        } catch (err) {
          console.warn(`[game ${record.id}] 事件记录无法读取，没有补上赛后交流的结束事件：`, err instanceof Error ? err.message : err);
        }
      }
    }
  }

  private constructor(
    readonly record: GameRecord,
    private readonly store: GameStore,
  ) {
    for (const p of record.players) {
      if (p.kind !== 'ai') continue;
      this.cursors[p.seat] = 0;
      this.ais[p.seat] = new AIPlayer(p.seat, record.sessions[p.seat], record.ai ?? DEFAULT_AI_CONFIG, {
        onSession: (s, sessionId) => {
          this.record.sessions[s] = sessionId;
          this.store.saveRecord(this.record);
        },
        onLiveSpeech: (s, action, speech) => this.broadcast({ kind: 'live', seat: s, action, speech }),
      });
    }
  }

  get id(): string {
    return this.record.id;
  }

  // 本局人数
  private get n(): number {
    return this.record.players.length;
  }

  private seatsFrom(start: number): number[] {
    return seatsFrom(start, this.n);
  }

  private nextSeat(seat: number): number {
    return nextSeat(seat, this.n);
  }

  get hasHumans(): boolean {
    return Object.keys(this.record.humanTokens).length > 0;
  }

  private isHuman(seat: number): boolean {
    return seat in this.record.humanTokens;
  }

  summary(): GameSummary {
    const { id, createdAt, status, winner, players, setup, ai } = this.record;
    const postgame = this.record.postgame ?? 'none';
    const debug = !!this.record.debug;
    return { id, createdAt, status, winner, players, hasHumans: this.hasHumans, setup, postgame, ai, debug, paused: this.paused };
  }

  actingNow(): { seat: number; action: ActionType }[] {
    return [...this.acting.entries()].map(([seat, action]) => ({ seat, action }));
  }

  seatForToken(token: string): number | null {
    const entry = Object.entries(this.record.humanTokens).find(([, t]) => t === token);
    return entry ? Number(entry[0]) : null;
  }

  pendingRequestFor(seat: number): HumanRequest | null {
    return this.pendingHumans.get(seat)?.request ?? null;
  }

  // 人类玩家提交动作；返回错误信息，或 null 表示已接受
  submitHuman(seat: number, submission: ActionSubmission): string | null {
    const pending = this.pendingHumans.get(seat);
    if (!pending) return '现在不需要你行动';
    const early = this.isEarlyAssassination(seat, pending.request.action, submission);
    if (!early && submission.action !== pending.request.action) return `现在需要的动作是 ${pending.request.action}`;
    const error = early ? null : pending.validate(submission);
    if (error) return error;
    this.pendingHumans.delete(seat);
    this.broadcast({ kind: 'request_done', seat, id: pending.request.id });
    pending.resolve(submission);
    return null;
  }

  stop(): void {
    this.setPaused(false); // 暂停中等着的调用会因为中止而结束
    this.abortController.abort();
    for (const pending of this.pendingHumans.values()) pending.reject(new GameAborted());
    this.pendingHumans.clear();
  }

  // 刺客在组队和任务阶段轮到自己行动时，可以不做要求的动作，改为提交 assassinate 发起提前刺杀（其他字段都忽略），
  // 之后直接进入刺杀阶段（邪恶方亮明身份并讨论，最后由刺客选目标）
  private canAssassinateEarly(seat: number): boolean {
    return (
      this.record.status === 'running' && this.phase === 'play' && this.earlySeat === null && this.record.roles[seat] === 'assassin'
    );
  }

  private isEarlyAssassination(seat: number, requested: ActionType, o: ActionSubmission): boolean {
    return o.action === 'assassinate' && requested !== 'assassinate' && this.canAssassinateEarly(seat);
  }

  // 记下提前刺杀并取消其他人类玩家还没完成的请求；正在思考的 AI 不打断，等它们做完（结果作废）再结算
  private declareEarly(seat: number): void {
    this.earlySeat = seat;
    this.record.earlySeat = seat;
    this.store.saveRecord(this.record);
    for (const [s, pending] of this.pendingHumans) {
      this.broadcast({ kind: 'request_done', seat: s, id: pending.request.id });
      pending.reject(new EarlyAssassination());
    }
    this.pendingHumans.clear();
  }

  // ---------- 事件 ----------

  private broadcast(msg: StreamMessage): void {
    this.bus.emit('message', msg);
  }

  private emit(body: GameEventBody, visibility: Visibility): GameEvent {
    const past = this.replay.shift();
    if (past) {
      if (past.type !== body.type) throw new Error(`对局记录和流程对不上：第 ${past.seq} 条是 ${past.type}，应该是 ${body.type}`);
      return past;
    }
    if (this.record.submitted && (body.type === 'team_vote' || body.type === 'mission_cards')) {
      delete this.record.submitted;
      this.store.saveRecord(this.record);
    }
    const event = { ...body, seq: this.events.length + 1, ts: Date.now(), visibility } as GameEvent;
    this.events.push(event);
    this.store.appendEvent(this.id, event);
    this.broadcast({ kind: 'event', event });
    return event;
  }

  private setStatus(status: GameRecord['status'], winner?: Team): void {
    this.record.status = status;
    if (winner) this.record.winner = winner;
    this.store.saveRecord(this.record);
    this.broadcast({ kind: 'game', summary: this.summary() });
  }

  private visibleTo(e: GameEvent, seat: number): boolean {
    return e.visibility.kind === 'public' || (e.visibility.kind === 'players' && e.visibility.seats.includes(seat));
  }

  // 该 AI 上次行动之后、它能看到的新事件，渲染成文本。看到哪里等它答完再存盘（见 askAI），
  // 中途停服的话，继续对局时会把这些事件重新发给它
  private pendingFor(seat: number): string {
    const ctx = {
      viewer: seat,
      players: this.record.players,
    };
    const lines = this.events
      .filter((e) => e.seq > this.cursors[seat] && this.visibleTo(e, seat))
      .map((e) => renderEvent(e, ctx))
      .filter((t): t is string => t !== null);
    this.cursors[seat] = this.events.length;
    return lines.join('\n\n');
  }

  private checkAborted(): void {
    if (this.abortController.signal.aborted) throw new GameAborted();
    // 发起提前刺杀后，组队和任务里不再开始新的调用
    if (this.earlySeat !== null && this.phase === 'play') throw new EarlyAssassination();
  }

  private setActing(seat: number, action: ActionType, active: boolean): void {
    if (active) this.acting.set(seat, action);
    else this.acting.delete(seat);
    this.broadcast({ kind: 'status', seat, action, active });
  }

  // ---------- 询问玩家 ----------

  private async ask(
    seat: number,
    action: ActionType,
    ctx: ActionContext,
    validate: Validator,
    fallback: () => ActionSubmission,
    extra: Partial<HumanRequest> = {},
  ): Promise<ActionSubmission> {
    const past = this.recorded(seat, action);
    if (past) return past;
    this.checkAborted();
    const task = this.isHuman(seat)
      ? this.askHuman(seat, action, ctx, validate, extra)
      : this.askAI(seat, action, ctx, validate, fallback);
    this.inflight.add(task);
    try {
      const out = await task;
      if (this.isEarlyAssassination(seat, action, out)) this.declareEarly(seat);
      this.checkAborted(); // 等待期间刺客发起了提前刺杀，这次的结果作废
      if (action === 'vote' || action === 'mission') {
        this.record.submitted = { ...this.record.submitted, [seat]: out };
        this.store.saveRecord(this.record);
      }
      return out;
    } finally {
      this.inflight.delete(task);
    }
  }

  // 继续对局时取出这一步当时的结果；返回 null 表示中断前还没做完，照常询问
  private recorded(seat: number, action: ActionType): ActionSubmission | null {
    const [e, next] = this.replay;
    if (!e) {
      const saved = this.record.submitted?.[seat];
      return saved?.action === action ? saved : null;
    }
    if (action === 'vote' && e.type === 'team_vote') return { action, vote: e.votes[seat] };
    if (action === 'mission' && e.type === 'mission_cards') return { action, mission_card: e.cards[seat] };
    if ((action === 'speak' || action === 'evil_discuss') && e.type === 'speech' && e.seat === seat) return { action, speech: e.text };
    if (action === 'propose' || action === 'final_team') {
      // 提名前面有一条发言（最终提名时可以没有）
      const speech = e.type === 'speech' ? e.text : undefined;
      const proposed = e.type === 'speech' ? next : e;
      if (proposed?.type === 'team_proposed' && proposed.leader === seat) return { action, speech, team: proposed.team };
    }
    this.checkAborted(); // 中断前刺客已经发起了提前刺杀：离开组队和任务，进入刺杀阶段
    throw new Error(`对局记录和流程对不上：第 ${e.seq} 条是 ${e.type}，这一步是 ${seat}号 ${action}`);
  }

  private async askHuman(
    seat: number,
    action: ActionType,
    ctx: ActionContext,
    validate: Validator,
    extra: Partial<HumanRequest>,
  ): Promise<ActionSubmission> {
    const request: HumanRequest = { id: randomUUID(), seat, action, ...ctx, ...extra };
    if (this.canAssassinateEarly(seat)) request.canAssassinate = true;
    this.setActing(seat, action, true);
    try {
      const out = await new Promise<ActionSubmission>((resolve, reject) => {
        this.pendingHumans.set(seat, { request, validate, resolve, reject });
        this.broadcast({ kind: 'request', request });
      });
      if (out.speech !== undefined) out.speech = sanitizeSpeech(out.speech).slice(0, MAX_SPEECH_CHARS);
      return out;
    } finally {
      this.setActing(seat, action, false);
    }
  }

  // again：这个 AI 可能已经收到过同样的请求（中断时正在进行的那次），和出错重试一样要说明是重新提交
  private async callAI(seat: number, action: ActionType, prompt: string, again: boolean): Promise<ActResult> {
    for (let attempt = 0; ; attempt++) {
      this.checkAborted();
      await this.waitWhilePaused();
      this.checkAborted();
      this.setActing(seat, action, true);
      try {
        const text = attempt === 0 && !again ? prompt : `【裁判】（上一次请求意外中断，请重新提交。）\n\n${prompt}`;
        return await this.ais[seat].act(text, action, this.abortController.signal);
      } catch (err) {
        this.checkAborted();
        const message = err instanceof Error ? err.message : String(err);
        this.emit({ type: 'ai_error', seat, action, message }, SPECTATOR);
        if (attempt >= MAX_CALL_RETRIES) throw err;
        await new Promise((r) => setTimeout(r, 3000 * 2 ** attempt));
      } finally {
        this.setActing(seat, action, false);
      }
    }
  }

  private async askAI(
    seat: number,
    action: ActionType,
    ctx: ActionContext,
    validate: Validator,
    fallback: () => ActionSubmission,
  ): Promise<ActionSubmission> {
    const again = this.events.length === this.resumedAt; // 继续之后还没有新事件，说明这就是中断时没做完的那一步
    const pending = this.pendingFor(seat);
    let prompt = [pending, actionInstruction(action, ctx, this.canAssassinateEarly(seat))].filter(Boolean).join('\n\n');

    for (let i = 0; i <= MAX_INVALID_RETRIES; i++) {
      const res = await this.callAI(seat, action, prompt, again && i === 0);
      this.record.cursors = { ...this.record.cursors, [seat]: this.cursors[seat] };
      this.store.saveRecord(this.record);
      this.emit(
        {
          type: 'ai_usage',
          seat,
          action,
          costUsd: res.sessionCostUsd,
          durationMs: res.durationMs,
          cacheRead: res.usage.cacheRead,
          cacheWrite: res.usage.cacheWrite,
          input: res.usage.input,
          output: res.usage.output,
        },
        SPECTATOR,
      );
      if (res.thinking) this.emit({ type: 'thought', seat, action, summary: res.thinking }, SPECTATOR);

      const out = res.output;
      const error = this.isEarlyAssassination(seat, action, out)
        ? null
        : out.action !== action
          ? `本次需要的 action 是 ${action}，你提交的是 ${out.action}`
          : validate(out);
      if (!error) {
        if (out.speech !== undefined) out.speech = sanitizeSpeech(out.speech).slice(0, MAX_SPEECH_CHARS);
        return out;
      }
      this.emit({ type: 'ai_error', seat, action, message: `提交无效：${error}` }, SPECTATOR);
      prompt = invalidInstruction(action, error);
    }

    this.emit({ type: 'ai_error', seat, action, message: '多次提交无效，裁判代为执行默认动作' }, SPECTATOR);
    return fallback();
  }

  // ---------- 调试模式 ----------

  setDebug(on: boolean): void {
    this.record.debug = on;
    this.store.saveRecord(this.record);
    if (!on) this.setPaused(false);
    this.broadcast({ kind: 'game', summary: this.summary() });
  }

  // 暂停：已经发起的 AI 调用照常完成，还没发起的等继续后再发起；人类玩家的操作不受影响
  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    if (!paused) {
      for (const resume of this.resumeWaiters) resume();
      this.resumeWaiters.clear();
    }
    this.broadcast({ kind: 'game', summary: this.summary() });
  }

  private async waitWhilePaused(): Promise<void> {
    if (!this.paused) return;
    const signal = this.abortController.signal;
    await new Promise<void>((resolve, reject) => {
      const resume = () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        this.resumeWaiters.delete(resume);
        reject(new GameAborted());
      };
      this.resumeWaiters.add(resume);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  // 调试提问的参数检查：返回错误信息，或 null 表示可以
  debugAskError(seat: unknown, question: unknown): string | null {
    if (!this.record.debug) return '只有调试模式下才能向 AI 提问';
    if (typeof seat !== 'number' || !this.ais[seat]) return '只能向 AI 玩家提问';
    if (!this.ais[seat].sessionId) return '这个 AI 还没有在游戏里行动过，没有可以提问的记忆';
    if (this.debugPending.has(seat)) return '上一个问题还没回答完';
    if (typeof question !== 'string' || !question.trim()) return '请输入问题';
    return null;
  }

  // 以裁判身份向某个 AI 提问。在从它的游戏会话 fork 出来的会话里回答：带着游戏里的记忆，但不进入游戏，
  // 问答记成仅观众可见的事件，其他 AI 看不到。调用前要先用 debugAskError 检查
  async debugAsk(seat: number, question: string): Promise<void> {
    const id = randomUUID();
    const q = question.trim().slice(0, MAX_SPEECH_CHARS);
    this.debugPending.add(seat);
    this.emit({ type: 'debug_ask', id, seat, question: q }, SPECTATOR);
    // 第一次问，或者它在游戏里又行动过：从游戏会话重新 fork，好让它知道最新的情况；否则接着上一次的调试对话问
    const calls = this.events.filter((e) => e.type === 'ai_usage' && e.seat === seat).length;
    const thread = this.debugThreads[seat];
    const fork = !thread || thread.calls !== calls;
    const prompt = [
      `【裁判·调试】这是游戏之外的调试提问。你的回答不会进入游戏，其他玩家看不到，也不会影响接下来的对局，所以请如实回答，不需要隐瞒身份、想法或策略。`,
      `问题：${sanitizeSpeech(q)}`,
      `请提交 action=chat，把回答写在 speech 里。`,
    ].join('\n');
    try {
      const res = await askDebug(this.record.ai ?? DEFAULT_AI_CONFIG, prompt, fork ? this.ais[seat].sessionId! : thread.sessionId, fork);
      this.debugThreads[seat] = { sessionId: res.sessionId, calls };
      if (!this.record.debugSessions?.includes(res.sessionId)) {
        this.record.debugSessions = [...(this.record.debugSessions ?? []), res.sessionId];
        this.store.saveRecord(this.record);
      }
      this.emit({ type: 'debug_answer', id, seat, answer: res.answer, thinking: res.thinking || undefined, forked: fork }, SPECTATOR);
    } catch (err) {
      this.emit({ type: 'debug_answer', id, seat, error: err instanceof Error ? err.message : String(err), forked: fork }, SPECTATOR);
    } finally {
      this.debugPending.delete(seat);
    }
  }

  // ---------- 校验 ----------

  private static needSpeech: Validator = (o) => (o.speech && o.speech.trim() ? null : '缺少 speech');

  private static teamValidator(size: number, players: number, speechRequired: boolean): Validator {
    return (o) => {
      if (speechRequired && !(o.speech && o.speech.trim())) return '缺少 speech';
      if (!o.team) return '缺少 team';
      const unique = new Set(o.team);
      if (unique.size !== o.team.length) return 'team 中有重复的座位号';
      if (o.team.some((s) => !Number.isInteger(s) || s < 1 || s > players)) return `座位号必须在 1 到 ${players} 之间`;
      if (o.team.length !== size) return `队伍人数必须正好是 ${size} 人，你提名了 ${o.team.length} 人`;
      return null;
    };
  }

  // ---------- 主流程 ----------

  async run(): Promise<void> {
    try {
      const winner = await this.play();
      this.setStatus('finished', winner);
    } catch (err) {
      if (err instanceof GameAborted || this.abortController.signal.aborted) {
        this.setStatus('aborted');
      } else {
        console.error(`[game ${this.id}]`, err);
        this.setStatus('error');
      }
    }
  }

  // 继续一局因为服务停掉而中断的对局。重走流程时不调用模型、也不等待，会一口气走到断点
  async resume(): Promise<void> {
    this.replay = this.events.filter((e) => !SIDE_EVENTS.has(e.type));
    this.resumedAt = this.events.length;
    this.earlySeat = this.record.earlySeat ?? null;
    this.setStatus('running');
    await this.run();
  }

  private async play(): Promise<Team> {
    const { roles, players, firstLeader, setup } = this.record;

    this.emit({ type: 'game_start', players, firstLeader, setup }, PUBLIC);
    for (let seat = 1; seat <= this.n; seat++) {
      const { text, marks } = knowledgeFor(seat, roles);
      this.emit({ type: 'role_assigned', seat, role: roles[seat], knowledge: text, marks }, only(seat));
    }

    try {
      return await this.playMissions();
    } catch (err) {
      if (this.earlySeat === null || this.abortController.signal.aborted) throw err;
      // 等还在思考的 AI 做完再结算，之后它们还要被问话，同一个 AI 会话不能同时有两个调用
      await Promise.allSettled([...this.inflight]);
      return this.assassination(this.earlySeat);
    }
  }

  private async playMissions(): Promise<Team> {
    const { firstLeader } = this.record;
    let leader = firstLeader;
    let successes = 0;
    let failures = 0;

    const sizes = teamSizes(this.n);
    for (let mission = 1; mission <= sizes.length; mission++) {
      const teamSize = sizes[mission - 1];
      let team: number[] | null = null;

      for (let attempt = 1; attempt <= MAX_ATTEMPTS && !team; attempt++) {
        team = await this.teamRound(mission, attempt, leader, teamSize);
        leader = this.nextSeat(leader);
        if (!team && attempt === MAX_ATTEMPTS) {
          return this.finish('evil', `第 ${mission} 个任务的组队连续 ${MAX_ATTEMPTS} 次被否决`);
        }
      }

      const success = await this.runMission(mission, team!);
      if (success) successes++;
      else failures++;

      if (failures >= 3) return this.finish('evil', '3 个任务失败');
      if (successes >= 3) return this.assassination();
    }
    throw new Error('unreachable');
  }

  // 一次组队：队长提名 → 依次发言 → 队长最终提名 → 全员投票。组队成功返回队伍，否则返回 null
  private async teamRound(mission: number, attempt: number, leader: number, teamSize: number): Promise<number[] | null> {
    this.emit({ type: 'round_start', mission, attempt, leader, teamSize, failsRequired: failsRequired(mission) }, PUBLIC);
    const ctx: ActionContext = { mission, attempt, leader, teamSize };
    const defaultTeam = () => this.seatsFrom(leader).slice(0, teamSize);

    const proposal = await this.ask(leader, 'propose', ctx, Game.teamValidator(teamSize, this.n, true), () => ({
      action: 'propose',
      speech: '（未能正常发言）',
      team: defaultTeam(),
    }));
    this.emit({ type: 'speech', seat: leader, kind: 'propose', text: proposal.speech! }, PUBLIC);
    this.emit({ type: 'team_proposed', leader, team: sorted(proposal.team!), final: false }, PUBLIC);

    const discussCtx: ActionContext = { ...ctx, team: sorted(proposal.team!) };
    for (const seat of this.seatsFrom(this.nextSeat(leader)).slice(0, this.n - 1)) {
      const out = await this.ask(seat, 'speak', discussCtx, Game.needSpeech, () => ({ action: 'speak', speech: '（沉默）' }));
      this.emit({ type: 'speech', seat, kind: 'discuss', text: out.speech! }, PUBLIC);
    }

    const final = await this.ask(leader, 'final_team', discussCtx, Game.teamValidator(teamSize, this.n, false), () => ({
      action: 'final_team',
      team: proposal.team,
    }));
    const team = sorted(final.team!);
    if (final.speech) this.emit({ type: 'speech', seat: leader, kind: 'final', text: final.speech }, PUBLIC);
    this.emit({ type: 'team_proposed', leader, team, final: true }, PUBLIC);

    // 全员同时投票
    const voteCtx: ActionContext = { ...ctx, team };
    const seats = this.seatsFrom(1);
    const outs = await Promise.all(
      seats.map((seat) =>
        this.ask(
          seat,
          'vote',
          voteCtx,
          (o) => (o.vote ? null : '缺少 vote'),
          () => ({ action: 'vote', vote: 'approve' }),
        ),
      ),
    );
    const votes = Object.fromEntries(seats.map((seat, i) => [seat, outs[i].vote!])) as Record<number, 'approve' | 'reject'>;
    const approvals = Object.values(votes).filter((v) => v === 'approve').length;
    const approved = approvals > this.n / 2;
    this.emit({ type: 'team_vote', mission, attempt, team, votes, approved }, PUBLIC);
    return approved ? team : null;
  }

  // 执行任务：所有队员同时出牌（正义方只能出成功）
  private async runMission(mission: number, team: number[]): Promise<boolean> {
    const { roles } = this.record;
    const ctx: ActionContext = { mission, team };
    const minDelay = this.hasHumans && !this.replay.length
      ? new Promise((r) => setTimeout(r, MISSION_MIN_MS + Math.random() * MISSION_JITTER_MS))
      : Promise.resolve();

    const cardsPromise = Promise.all(
      team.map(async (seat) => {
        const evil = isEvil(roles[seat]);
        const out = await this.ask(
          seat,
          'mission',
          ctx,
          (o) => {
            if (!o.mission_card) return '缺少 mission_card';
            if (o.mission_card === 'fail' && !evil) return '正义方只能出 success';
            return null;
          },
          () => ({ action: 'mission', mission_card: 'success' }),
          { canFail: evil },
        );
        return out.mission_card!;
      }),
    );
    const [cards] = await Promise.all([cardsPromise, minDelay]);
    const cardMap = Object.fromEntries(team.map((seat, i) => [seat, cards[i]]));
    this.emit({ type: 'mission_cards', mission, cards: cardMap }, SPECTATOR);

    const fails = cards.filter((c) => c === 'fail').length;
    const success = fails < failsRequired(mission);
    this.emit({ type: 'mission_result', mission, team, fails, success }, PUBLIC);
    return success;
  }

  // 正义方完成 3 个任务、或者刺客提前发起刺杀（declaredBy）后进入刺杀：邪恶方亮明身份并讨论，最后由刺客决定
  private async assassination(declaredBy?: number): Promise<Team> {
    this.phase = 'assassination';
    const { roles } = this.record;
    const evil = this.seatsFrom(1)
      .filter((s) => isEvil(roles[s]))
      .map((seat) => ({ seat, role: roles[seat] }));
    const assassin = evil.find((e) => e.role === 'assassin')!.seat;
    this.emit({ type: 'assassination_start', evil, declaredBy }, PUBLIC);

    const goodSeats = this.seatsFrom(1).filter((s) => !isEvil(roles[s]));
    const targetError = (o: ActionSubmission) =>
      o.target === undefined
        ? '缺少 target'
        : goodSeats.includes(o.target)
          ? null
          : `target 必须是正义方玩家的座位号（${goodSeats.join('、')}）`;
    const settle = (target: number): Team => {
      const prefix = declaredBy ? '提前刺杀：' : '';
      const hit = roles[target] === 'merlin';
      this.emit({ type: 'assassination', assassin, target, targetRole: roles[target], hit }, PUBLIC);
      return hit
        ? this.finish('evil', `${prefix}刺客刺中了梅林（${target}号）`)
        : this.finish('good', `${prefix}刺客刺杀 ${target}号 失败，梅林幸存`);
    };

    // 刺客先发言，然后其他邪恶方玩家发言，最后刺客做决定。
    // 人类刺客发言时可以同时选目标，直接刺杀（发言可以不写），跳过后面的讨论
    const order = [assassin, ...evil.map((e) => e.seat).filter((s) => s !== assassin)];
    for (const seat of order) {
      const direct = seat === assassin && this.isHuman(seat);
      const out = await this.ask(
        seat,
        'evil_discuss',
        {},
        direct ? (o) => (o.target === undefined ? Game.needSpeech(o) : targetError(o)) : Game.needSpeech,
        () => ({ action: 'evil_discuss', speech: '（沉默）' }),
        direct ? { targets: goodSeats } : {},
      );
      if (direct && out.target !== undefined) {
        if (out.speech?.trim()) this.emit({ type: 'speech', seat, kind: 'assassinate', text: out.speech }, PUBLIC);
        return settle(out.target);
      }
      this.emit({ type: 'speech', seat, kind: 'assassin_discuss', text: out.speech! }, PUBLIC);
    }

    const decision = await this.ask(
      assassin,
      'assassinate',
      {},
      targetError,
      () => ({ action: 'assassinate', target: goodSeats[Math.floor(Math.random() * goodSeats.length)] }),
      { targets: goodSeats },
    );
    // 刺杀宣言可选
    if (decision.speech?.trim()) this.emit({ type: 'speech', seat: assassin, kind: 'assassinate', text: decision.speech }, PUBLIC);

    return settle(decision.target!);
  }

  private finish(winner: Team, reason: string): Team {
    this.phase = 'over';
    this.emit({ type: 'game_over', winner, reason, roles: this.record.roles }, PUBLIC);
    return winner;
  }

  // ---------- 赛后交流 ----------

  // 赛后交流只能在对局正常结束后开启；一轮结束后可以再开一轮
  canStartPostgame(): boolean {
    return this.record.status === 'finished' && this.record.postgame !== 'running';
  }

  private setPostgame(postgame: PostgameStatus): void {
    this.record.postgame = postgame;
    this.store.saveRecord(this.record);
    this.broadcast({ kind: 'game', summary: this.summary() });
  }

  // 本局结果和全部身份，给 AI 做赛后交流的背景
  private recap(): string {
    const over = this.events.findLast((e) => e.type === 'game_over');
    if (over?.type !== 'game_over') return '';
    const name = (seat: number) => this.record.players.find((p) => p.seat === seat)?.name ?? `${seat}号`;
    const roles = this.seatsFrom(1)
      .map((s) => `${s}号「${name(s)}」${ROLE_NAME[over.roles[s]]}`)
      .join('，');
    return `${over.winner === 'good' ? '正义方' : '邪恶方'}获胜（${over.reason}）。全部身份：${roles}。`;
  }

  // 赛后单独对话的参数检查：只能找除自己以外的 AI 说话，返回错误信息，或 null 表示可以
  chatError(from: number, to: unknown, text: unknown): string | null {
    if (typeof to !== 'number' || to === from || this.record.players.find((p) => p.seat === to)?.kind !== 'ai') {
      return '只能选择一名 AI 玩家对话';
    }
    if (typeof text !== 'string' || !sanitizeSpeech(text)) return '请输入要说的话';
    return null;
  }

  // 赛后单独对话：人类玩家对一名 AI 说一段话，这名 AI 回复。对话公开，其他 AI 之后发言时也能看到。
  // 调用前要先用 chatError 检查；和一轮赛后交流一样占用赛后交流的状态，同一时间只能有一个
  async runChat(from: number, to: number, text: string): Promise<void> {
    const before = this.record.postgame ?? 'none';
    // 这名 AI 还没在赛后说过话时，告诉它本局结果和全部身份
    const recap = this.events.some((e) => e.type === 'speech' && e.seat === to && (e.kind === 'reflect' || e.kind === 'chat'))
      ? undefined
      : this.recap();
    const name = this.record.players.find((p) => p.seat === from)?.name ?? `${from}号`;
    this.abortController = new AbortController();
    this.setPostgame('running');
    this.emit({ type: 'speech', seat: from, kind: 'chat', to, text: sanitizeSpeech(text).slice(0, MAX_SPEECH_CHARS) }, PUBLIC);
    try {
      const out = await this.ask(to, 'chat', { recap, chatFrom: `${from}号「${name}」` }, Game.needSpeech, () => ({
        action: 'chat',
        speech: '（没有回应）',
      }));
      this.emit({ type: 'speech', seat: to, kind: 'chat', to: from, text: out.speech! }, PUBLIC);
    } catch (err) {
      if (!(err instanceof GameAborted) && !this.abortController.signal.aborted) {
        console.error(`[game ${this.id}] chat`, err);
      }
    } finally {
      // 单独对话不算一轮，结束后恢复原来的状态："赛后聊聊"还没开过的，按钮也不变成"再聊一轮"
      this.setPostgame(before === 'running' ? 'done' : before);
    }
  }

  // 一轮赛后交流：每人按座位顺序发言一次；人类可以跳过（提交空发言）
  async runPostgame(): Promise<void> {
    const round = this.events.filter((e) => e.type === 'postgame_start').length + 1;
    this.abortController = new AbortController();
    this.setPostgame('running');
    this.emit({ type: 'postgame_start', round }, PUBLIC);
    const ctx: ActionContext = { recap: this.recap(), round };
    try {
      for (const seat of this.seatsFrom(1)) {
        const human = this.isHuman(seat);
        const out = await this.ask(
          seat,
          'reflect',
          ctx,
          human ? () => null : Game.needSpeech,
          () => ({ action: 'reflect', speech: '（没有发言）' }),
        );
        if (out.speech?.trim()) this.emit({ type: 'speech', seat, kind: 'reflect', text: out.speech }, PUBLIC);
      }
    } catch (err) {
      if (!(err instanceof GameAborted) && !this.abortController.signal.aborted) {
        console.error(`[game ${this.id}] postgame`, err);
      }
    } finally {
      this.emit({ type: 'postgame_end' }, PUBLIC);
      this.setPostgame('done');
    }
  }
}

function sorted(team: number[]): number[] {
  return [...team].sort((a, b) => a - b);
}
