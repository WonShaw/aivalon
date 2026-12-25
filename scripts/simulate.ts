// 不调用模型，用 8 个脚本"人类"随机行动跑完整局，检查状态机、身份分配和信息可见性
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PRESETS, buildSetup } from '../shared/setup.ts';
import { ROLE_TEAM, seesEverything, type ActionSubmission, type GameEvent, type HumanRequest, type RolePreference, type StreamMessage } from '../shared/types.ts';
import { deriveBoard } from '../web/derive.ts';
import { Game } from '../server/game/engine.ts';
import { AI_NAMES } from '../server/ai/names.ts';
import { AIPlayer } from '../server/ai/player.ts';
import { renderEvent } from '../server/ai/prompts.ts';
import { AI_AVATARS, isAvatarId } from '../shared/avatars.ts';

// 每个 AI 名字都有自己的头像，并且不重复
const aiAvatars = AI_NAMES.map((n) => AI_AVATARS[n]);
if (!aiAvatars.every(isAvatarId) || new Set(aiAvatars).size !== AI_NAMES.length) throw new Error('AI avatars missing or duplicated');
import { GameStore } from '../server/game/store.ts';
import { messageVisible } from '../server/game/visibility.ts';

const dir = mkdtempSync(join(tmpdir(), 'aivalon-sim-'));
const store = new GameStore(dir);
const pick = <T,>(a: T[]) => a[Math.floor(Math.random() * a.length)];

function answer(r: HumanRequest, players: number): ActionSubmission {
  const seats = Array.from({ length: players }, (_, i) => i + 1);
  const team = () => [...seats].sort(() => Math.random() - 0.5).slice(0, r.teamSize!);
  switch (r.action) {
    case 'propose': return { action: r.action, speech: '我提名', team: team() };
    case 'speak': return { action: r.action, speech: '我发言' };
    case 'final_team': return { action: r.action, team: r.team! };
    case 'vote': return { action: r.action, vote: Math.random() < 0.6 ? 'approve' : 'reject' };
    case 'mission': return { action: r.action, mission_card: r.canFail && Math.random() < 0.5 ? 'fail' : 'success' };
    case 'evil_discuss': return { action: r.action, speech: '讨论' };
    case 'assassinate': return { action: r.action, ...(Math.random() < 0.5 ? { speech: '刺杀' } : {}), target: pick(r.targets!) }; // 刺杀宣言可选
    case 'reflect': return { action: r.action, speech: r.seat % 3 === 0 ? '' : '这局很好玩' }; // 每 3 个座位有一个跳过
    case 'chat': throw new Error('only AI players are asked to chat');
  }
}

// early：从第几个行动请求起，轮到刺客时由他发起提前刺杀
async function simulate(players: number, presetName: string, prefs: RolePreference[], early?: number): Promise<void> {
  const setup = buildSetup(PRESETS[players].find((p) => p.name === presetName)!.options);
  const humans = prefs.map((role, i) => ({ name: `玩家${i + 1}`, role }));
  const game = Game.create(store, { humans, setup });
  const { roles } = game.record;

  // 身份分配：数量与配置一致，指定的偏好都被满足
  const assigned = Object.values(roles).sort().join(',');
  if (assigned !== [...setup].sort().join(',')) throw new Error(`roles ${assigned} do not match setup`);
  const humanSeats = game.record.players.filter((p) => p.kind === 'human').map((p) => p.seat);
  prefs.forEach((pref, i) => {
    const seat = game.record.players.find((p) => p.name === `玩家${i + 1}`)!.seat;
    const role = roles[seat];
    if (pref !== 'random' && pref !== role && pref !== ROLE_TEAM[role]) throw new Error(`pref ${pref} got ${role}`);
  });
  if (humanSeats.length !== prefs.length) throw new Error('wrong human count');

  const seen: Record<number, string[]> = {};
  let requests = 0;
  let declarer: number | null = null;
  const cancelled = new Set<string>(); // 提前刺杀时被取消的请求
  game.bus.on('message', (msg: StreamMessage) => {
    for (let seat = 1; seat <= players; seat++) {
      if (messageVisible(msg, { kind: 'player', seat }) && msg.kind === 'event') (seen[seat] ??= []).push(msg.event.type);
    }
    if (msg.kind === 'request_done' && declarer !== null) cancelled.add(msg.id);
    if (msg.kind !== 'request') return;
    const r = msg.request;
    // 只有刺客在组队和任务阶段的请求可以改为提前刺杀
    const playAction = !['evil_discuss', 'assassinate', 'reflect'].includes(r.action);
    if (!!r.canAssassinate !== (roles[r.seat] === 'assassin' && playAction)) throw new Error(`canAssassinate wrong: ${roles[r.seat]} ${r.action}`);
    const declare = early !== undefined && ++requests >= early && declarer === null && r.canAssassinate;
    setTimeout(() => {
      if (declare) {
        const other = humanSeats.find((s) => s !== r.seat && game.pendingRequestFor(s));
        if (other && !game.submitHuman(other, { action: 'assassinate', target: r.seat })) throw new Error('non-assassin assassinated early');
        declarer = r.seat;
        const err = game.submitHuman(r.seat, { action: 'assassinate' });
        if (err) throw new Error(`early assassination rejected: ${err}`);
        return;
      }
      if (r.action === 'mission' && !r.canFail && !game.submitHuman(r.seat, { action: 'mission', mission_card: 'fail' })) {
        throw new Error('good player was allowed to fail');
      }
      const err = game.submitHuman(r.seat, answer(r, players));
      if (err && !cancelled.has(r.id)) throw new Error(`rejected valid answer: ${err}`);
    }, 1);
  });

  await game.run();

  // 提前刺杀：没有后续的组队、投票和任务结果，直接进入刺杀阶段：邪恶方全部亮明身份、依次讨论，再由刺客选目标
  if (declarer !== null) {
    const start = game.events.findIndex((e) => e.type === 'assassination_start');
    const e = game.events[start];
    const evil = Object.values(roles).filter((r) => ROLE_TEAM[r] === 'evil').length;
    if (e?.type !== 'assassination_start' || e.declaredBy !== declarer || e.evil.length !== evil) throw new Error('early assassination did not start');
    const after = game.events.slice(start);
    const types = after.map((x) => x.type);
    if (types.some((t) => t === 'round_start' || t === 'team_vote' || t === 'mission_result' || t === 'team_proposed')) {
      throw new Error(`game continued after early assassination: ${types.join(',')}`);
    }
    if (after.filter((x) => x.type === 'speech' && x.kind === 'assassin_discuss').length !== evil) throw new Error('early assassination discussion wrong');
    const over = after.find((x) => x.type === 'game_over');
    if (!types.includes('assassination') || over?.type !== 'game_over' || !over.reason.startsWith('提前刺杀')) {
      throw new Error('early assassination did not finish');
    }
  }

  // 赛后交流：只能在正常结束后开启，一轮结束后可以再开一轮；跳过的人没有发言事件
  if (game.record.status === 'finished') {
    for (let round = 1; round <= 2; round++) {
      if (!game.canStartPostgame()) throw new Error(`postgame round ${round} should be available`);
      await game.runPostgame();
    }
    const starts = game.events.flatMap((e) => (e.type === 'postgame_start' ? [e.round] : []));
    const reflects = game.events.filter((e) => e.type === 'speech' && e.kind === 'reflect').length;
    const expected = 2 * Array.from({ length: players }, (_, i) => i + 1).filter((s) => s % 3 !== 0).length;
    if (starts.join() !== '1,2' || game.events.at(-1)?.type !== 'postgame_end' || reflects !== expected) {
      throw new Error(`postgame wrong: rounds=${starts.join()} reflects=${reflects}/${expected}`);
    }
    if (game.summary().postgame !== 'done') throw new Error('postgame status not done');
    // 赛后单独对话只能找 AI：这里全是脚本人类，任何对象都应该被拒绝
    if (game.chatError(1, 2, '你好') === null || game.chatError(1, 1, '你好') === null) throw new Error('chat with a human was allowed');
    // 从磁盘恢复后，事件和状态都要一致
    const loaded = Game.load(store, game.id)!;
    if (loaded.events.length !== game.events.length || loaded.summary().postgame !== 'done') throw new Error('load mismatch');

    // 赛后交流中途进程被停掉：磁盘上 postgame=running 且没有 postgame_end。重启后应当收尾，不再卡住
    const record = store.loadRecord(game.id)!;
    record.postgame = 'running';
    store.saveRecord(record);
    const file = join(dir, game.id, 'events.jsonl');
    writeFileSync(file, readFileSync(file, 'utf8').trimEnd().split('\n').slice(0, -1).join('\n') + '\n');
    Game.recoverInterrupted(store);
    const recovered = Game.load(store, game.id)!;
    if (
      recovered.summary().postgame !== 'done' ||
      !recovered.canStartPostgame() ||
      recovered.events.length !== game.events.length ||
      recovered.events.at(-1)?.type !== 'postgame_end' ||
      recovered.events.at(-1)?.seq !== game.events.at(-1)?.seq
    ) {
      throw new Error('interrupted postgame was not recovered');
    }
  }

  for (let seat = 1; seat <= players; seat++) {
    const roleEvents = seen[seat].filter((t) => t === 'role_assigned').length;
    const cards = seen[seat].filter((t) => t === 'mission_cards').length;
    if (roleEvents !== 1 || cards !== 0) throw new Error(`seat ${seat} visibility wrong: roles=${roleEvents} cards=${cards}`);
  }
  const over2 = game.events.findLast((e) => e.type === 'game_over');
  const reflects = game.events.filter((e) => e.type === 'speech' && e.kind === 'reflect').length;
  console.log(`[${players}人·${presetName}] → ${game.record.status}, ${over2?.type === 'game_over' ? over2.reason : '?'}，赛后发言 ${reflects} 条`);
}

// 所有座位都由脚本扮演"人类"，偏好覆盖：指定身份、指定阵营、随机
const randoms = (n: number): RolePreference[] => Array.from({ length: n }, () => 'random');
await simulate(8, '标准', ['merlin', 'assassin', 'good', 'evil', ...randoms(4)]);
await simulate(8, '奥伯伦', ['oberon', 'percival', 'evil', 'good', 'good', ...randoms(3)]);
await simulate(8, '入门', ['minion', 'minion', 'loyal', 'loyal', ...randoms(4)]);
await simulate(10, '标准', ['oberon', 'mordred', 'morgana', 'assassin', 'percival', ...randoms(5)]);
await simulate(10, '不含奥伯伦', ['evil', 'evil', 'evil', 'evil', ...randoms(6)]);
await simulate(10, '入门', ['minion', 'minion', 'minion', 'loyal', 'loyal', 'loyal', 'loyal', 'loyal', ...randoms(2)]);

// 提前刺杀：刺客在不同时机发起（提名、发言、投票、出任务牌……）
for (const at of [1, 3, 9, 12, 20, 35]) await simulate(8, '标准', randoms(8), at);
await simulate(10, '标准', randoms(10), 14);

// 不可满足的偏好要报错
try {
  Game.create(store, { humans: [{ name: 'a', role: 'merlin' }, { name: 'b', role: 'merlin' }], setup: buildSetup(PRESETS[8][0].options) });
  throw new Error('duplicate merlin was accepted');
} catch (e) {
  console.log('duplicate pick rejected:', (e as Error).message);
}
// 只给观众的内容（思考摘要、任务牌、出牌状态）：对局进行中玩家收不到；正常结束后玩家和观众一样都能收到
{
  const spectatorOnly = { kind: 'spectator' } as const;
  const thought: StreamMessage = {
    kind: 'event',
    event: { type: 'thought', seat: 2, action: 'speak', summary: '…', seq: 1, ts: 0, visibility: spectatorOnly },
  };
  const cards: StreamMessage = {
    kind: 'event',
    event: { type: 'mission_cards', mission: 1, cards: { 2: 'fail' }, seq: 2, ts: 0, visibility: spectatorOnly },
  };
  const missionStatus: StreamMessage = { kind: 'status', seat: 2, action: 'mission', active: true };
  const player = { kind: 'player', seat: 1 } as const;
  const during = seesEverything(player, 'running');
  const after = seesEverything(player, 'finished');
  if (during || !after || seesEverything(player, 'aborted') || !seesEverything({ kind: 'spectator' }, 'running')) {
    throw new Error('seesEverything wrong');
  }
  for (const msg of [thought, cards, missionStatus]) {
    if (messageVisible(msg, player, during) || !messageVisible(msg, player, after)) throw new Error(`${msg.kind} visibility wrong`);
  }
  console.log('full view visibility ok');
}

// 费用：每条 ai_usage 记的是该 AI 会话的累计值，总费用按每个会话的增量相加；累计值变小视为重置
{
  const usage = (seq: number, seat: number, costUsd: number): GameEvent => ({
    type: 'ai_usage', seat, action: 'speak', costUsd, durationMs: 0, cacheRead: 0, cacheWrite: 0, input: 0, output: 0,
    seq, ts: 0, visibility: { kind: 'spectator' },
  });
  const events = [usage(1, 1, 0.1), usage(2, 2, 0.2), usage(3, 1, 0.25), usage(4, 2, 0.5), usage(5, 1, 0.05)];
  const cost = deriveBoard(events, { kind: 'spectator' }).usage.costUsd;
  if (Math.abs(cost - (0.25 + 0.5 + 0.05)) > 1e-9) throw new Error(`cost total wrong: ${cost}`);
  console.log('cost accounting ok');
}

// 赛后交流中断、且事件文件最后一行被写坏：恢复不能抛错（否则服务起不来），状态仍要收尾，这局才能删除
{
  const record = store.listRecords().find((r) => r.status === 'finished')!;
  record.postgame = 'running';
  store.saveRecord(record);
  appendFileSync(join(dir, record.id, 'events.jsonl'), '{"type":"spee');
  Game.recoverInterrupted(store);
  if (store.loadRecord(record.id)!.postgame !== 'done') throw new Error('corrupt events blocked postgame recovery');
  store.deleteGame(record.id);
  console.log('corrupt events recovery ok');
}

console.log('visibility ok');

// 服务中途停掉再继续：AI 用随机行动代替模型。对局进行到随机的时刻，把磁盘上的记录原样拷出来（进程那一刻被杀掉的话，
// 留下的就是这些），从拷贝继续打完；继续之后也可能再次中断。检查已经发生的事情不变、没有重做、AI 没有漏看或重复看到事件
{
  type Prompts = Record<number, string[]>;
  interface Snapshot { store: GameStore; id: string; answered: Prompts; inflight: number[] }
  const AGAIN = '（上一次请求意外中断，请重新提交。）';
  const root = mkdtempSync(join(tmpdir(), 'aivalon-sim-')); // 每次中断拷一份，跑完一起删
  let game: Game;
  let answered: Prompts = {}; // 座位 -> 这个 AI 答完的提示词（相当于它的会话记录）
  let inflight = new Set<number>(); // 正在思考的 AI
  let speeches = 0;
  const say = () => `第 ${++speeches} 条发言`;
  const isAssassin = (seat: number) => game.record.roles[seat] === 'assassin';

  AIPlayer.prototype.act = async function (prompt, action) {
    const { seat } = this;
    const [self, mine] = [game, answered];
    inflight.add(seat);
    await new Promise((r) => setTimeout(r, Math.random() * 4));
    if (self === game) inflight.delete(seat);
    (mine[seat] ??= []).push(prompt);
    const { roles, players } = self.record;
    const seats = players.map((p) => p.seat);
    const size = Number([...prompt.matchAll(/(\d+) 人(?:的队伍|）)/g)].at(-1)?.[1]);
    const team = [...seats].sort(() => Math.random() - 0.5).slice(0, size);
    const output: ActionSubmission =
      isAssassin(seat) && !['evil_discuss', 'assassinate'].includes(action) && Math.random() < 0.05
        ? { action: 'assassinate' }
        : {
            action,
            speech: say(),
            team,
            vote: Math.random() < 0.6 ? 'approve' : 'reject',
            mission_card: ROLE_TEAM[roles[seat]] === 'evil' && Math.random() < 0.4 ? 'fail' : 'success',
            target: pick(seats.filter((s) => ROLE_TEAM[roles[s]] === 'good')),
          };
    return { output, thinking: '', sessionCostUsd: 0, durationMs: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  };

  const run = async (from: Snapshot | null, players: number, humans: number, snapshots: Snapshot[]): Promise<void> => {
    const at = from?.store ?? new GameStore(mkdtempSync(join(root, 'run-')));
    if (from) Game.recoverInterrupted(at);
    game = from
      ? Game.load(at, from.id)!
      : Game.create(at, { humans: randoms(humans).map((role, i) => ({ name: `玩家${i + 1}`, role })), setup: buildSetup(PRESETS[players][0].options) });
    answered = from?.answered ?? {};
    inflight = new Set();
    const g = game;
    const mine = answered;
    const before = JSON.stringify(g.events);
    const count = Object.fromEntries(g.record.players.map((p) => [p.seat, mine[p.seat]?.length ?? 0]));
    if (from && g.record.status !== 'interrupted') throw new Error(`status after restart: ${g.record.status}`);

    g.bus.on('message', (msg: StreamMessage) => {
      // 提前刺杀之后的阶段很短，多拷几份才覆盖得到
      if (Math.random() < (g.record.earlySeat === undefined ? 0.02 : 0.3)) {
        setTimeout(() => {
          if (game !== g || g.record.status !== 'running') return;
          const copy = mkdtempSync(join(root, 'cut-'));
          cpSync(join((at as unknown as { dir: string }).dir, g.id), join(copy, g.id), { recursive: true });
          snapshots.push({ store: new GameStore(copy), id: g.id, answered: structuredClone(mine), inflight: [...inflight] });
        }, Math.random() * 4);
      }
      if (msg.kind !== 'request') return;
      const r = msg.request;
      setTimeout(() => {
        if (g.pendingRequestFor(r.seat)?.id !== r.id) return; // 刺客提前刺杀，请求已经取消
        const out: ActionSubmission = r.canAssassinate && Math.random() < 0.05 ? { action: 'assassinate' } : answer(r, players);
        const err = g.submitHuman(r.seat, out.speech ? { ...out, speech: say() } : out);
        if (err) throw new Error(`rejected valid answer: ${err}`);
      }, Math.random() * 4);
    });
    // 已经发起提前刺杀、还没进入刺杀阶段：当时正在思考的结果作废，继续后不会再问
    const voided = g.record.earlySeat !== undefined && !g.events.some((e) => e.type === 'assassination_start');
    await (from ? g.resume() : g.run());

    if (g.record.status !== 'finished') throw new Error(`game ended as ${g.record.status}`);
    if (JSON.stringify(g.events.slice(0, JSON.parse(before).length)) !== before) throw new Error('resume changed past events');
    if (g.events.some((e, i) => e.seq !== i + 1)) throw new Error('event seq not contiguous');
    if (JSON.stringify(at.loadEvents(g.id)) !== JSON.stringify(g.events)) throw new Error('events on disk differ');
    const steps = (seat: number) =>
      g.events.filter(
        (e) =>
          (e.type === 'speech' && e.seat === seat && ['propose', 'discuss', 'assassin_discuss'].includes(e.kind)) ||
          (e.type === 'team_proposed' && e.final && e.leader === seat) ||
          e.type === 'team_vote' ||
          (e.type === 'mission_cards' && seat in e.cards) ||
          (e.type === 'assassination' && e.assassin === seat),
      ).length;
    for (const p of g.record.players.filter((x) => x.kind === 'ai')) {
      const prompts = mine[p.seat] ?? [];
      // 每一步只做一次（提前刺杀会让正在进行的一步作废，多做一次是正常的）
      const extra = prompts.length - steps(p.seat);
      if (extra !== 0 && !(extra === 1 && g.record.earlySeat !== undefined)) throw new Error(`seat ${p.seat} acted ${extra} extra times`);
      // 中断时正在思考的 AI 会被告知重新提交，其他人不会
      const again = prompts.slice(count[p.seat]).filter((t) => t.includes(AGAIN)).length;
      if (again !== (from && !voided && from.inflight.includes(p.seat) ? 1 : 0)) throw new Error(`seat ${p.seat} was told to resubmit ${again} times`);
      // 它能看到的每条事件，按顺序正好出现一次
      const text = prompts.join('\n\n');
      const lines = g.events
        .filter((e) => e.seq <= g.record.cursors![p.seat] && messageVisible({ kind: 'event', event: e }, { kind: 'player', seat: p.seat }))
        .map((e) => renderEvent(e, { viewer: p.seat, players: g.record.players }))
        .filter((t): t is string => t !== null);
      let pos = 0;
      for (const line of lines) {
        const found = text.indexOf(line, pos);
        if (found < 0) throw new Error(`seat ${p.seat} missed: ${line}`);
        if (text.split(line).length - 1 !== lines.filter((l) => l === line).length) throw new Error(`seat ${p.seat} saw twice: ${line}`);
        pos = found + line.length;
      }
    }
  };

  let resumed = 0;
  let early = 0; // 其中中断前已经发起提前刺杀的
  for (const [players, humans] of [[8, 1], [10, 1], [8, 0], [10, 2]]) {
    const snapshots: Snapshot[] = [];
    await run(null, players, humans, snapshots);
    for (let i = 0; i < 25 && snapshots.length; i++) {
      const next = snapshots.splice(Math.floor(Math.random() * snapshots.length), 1)[0];
      if (next.store.loadRecord(next.id)!.earlySeat !== undefined) early++;
      await run(next, players, humans, snapshots);
      resumed++;
    }
  }
  rmSync(root, { recursive: true });
  console.log(`resume ok: ${resumed} interruptions, ${early} after an early assassination`);
}
