import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import type {
  ActionSubmission,
  CreateGameRequest,
  HumanSeatRequest,
  CreateGameResponse,
  GameSummary,
  StreamMessage,
  Viewer,
} from '../shared/types.ts';
import { seesEverything } from '../shared/types.ts';
import { DEFAULT_AI_CONFIG, isAIConfig } from '../shared/ai.ts';
import { isAvatarId } from '../shared/avatars.ts';
import { validateHumanNames } from '../shared/names.ts';
import { STANDARD_SETUP, validateSetup } from '../shared/setup.ts';
import { deleteAISession } from './ai/player.ts';
import { Game } from './game/engine.ts';
import { GameStore, type GameRecord } from './game/store.ts';
import { messageVisible } from './game/visibility.ts';

const PORT = Number(process.env.AIVALON_API_PORT ?? 8787);
const WEB_DIST = join(import.meta.dirname, '..', 'dist', 'web');

const store = new GameStore();
const games = new Map<string, Game>(); // 本次进程里创建的对局

// 上次停掉服务时没打完的对局标记为中断（可以继续），没跑完的赛后交流收尾
Game.recoverInterrupted(store);

function recordSummary(r: GameRecord): GameSummary {
  return {
    id: r.id,
    createdAt: r.createdAt,
    status: r.status,
    winner: r.winner,
    players: r.players,
    hasHumans: Object.keys(r.humanTokens ?? {}).length > 0,
    setup: r.setup ?? STANDARD_SETUP,
    postgame: r.postgame ?? 'none',
    ai: r.ai,
    debug: !!r.debug,
    paused: false,
  };
}

// 对局或赛后交流正在进行（都会调用 AI），同一时间只允许一个
function isBusy(g: Game): boolean {
  return g.record.status === 'running' || g.record.postgame === 'running';
}

function runningGame(): Game | undefined {
  return [...games.values()].find(isBusy);
}

// 内存里的对局；不在内存里就从磁盘恢复，这样所有观看者都能收到之后的推送（例如赛后交流）
function loadGame(id: string): Game | null {
  let game = games.get(id);
  if (!game) {
    game = Game.load(store, id) ?? undefined;
    if (game) games.set(id, game);
  }
  return game ?? null;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return (text ? JSON.parse(text) : {}) as T;
}

// 根据凭证决定观看者身份：有人类玩家的对局，只能以玩家身份观看
function resolveViewer(record: GameRecord, token: string | null): Viewer | null {
  const tokens = record.humanTokens ?? {};
  if (token) {
    const entry = Object.entries(tokens).find(([, t]) => t === token);
    return entry ? { kind: 'player', seat: Number(entry[0]) } : null;
  }
  return Object.keys(tokens).length === 0 ? { kind: 'spectator' } : null;
}

function stream(req: IncomingMessage, res: ServerResponse, id: string, token: string | null): void {
  const game = loadGame(id);
  if (!game) return json(res, 404, { error: '对局不存在' });
  const viewer = resolveViewer(game.record, token);
  if (!viewer) return json(res, 403, { error: '这局有人类玩家参与，只能用玩家的专属链接查看' });

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  // 观众一直能看到全部信息；玩家在对局正常结束后、或者开了调试模式时也能看到，和观众一样
  const seesAllNow = () => seesEverything(viewer, game.record.status, !!game.record.debug);
  let seesAll = seesAllNow();
  const send = (msg: StreamMessage) => {
    if (messageVisible(msg, viewer, seesAll)) res.write(`data: ${JSON.stringify(msg)}\n\n`);
  };

  // 推送完整的当前状态；前端收到 hello 会先清空再接收
  const sendAll = () => {
    send({ kind: 'hello', viewer });
    send({ kind: 'game', summary: game.summary() });
    for (const event of game.events) send({ kind: 'event', event });

    for (const { seat, action } of game.actingNow()) send({ kind: 'status', seat, action, active: true });
    if (viewer.kind === 'player') {
      const pending = game.pendingRequestFor(viewer.seat);
      if (pending) send({ kind: 'request', request: pending });
    }
    send({ kind: 'synced', now: Date.now() });
  };
  sendAll();

  // 对局刚结束（或刚开调试模式）时重推一遍，之前没推给玩家的内容（思考摘要、其他人的身份、任务牌、调用统计）不用刷新页面也能看到
  const onMessage = (msg: StreamMessage) => {
    if (!seesAll && seesAllNow()) {
      seesAll = true;
      return sendAll();
    }
    send(msg);
  };
  game.bus.on('message', onMessage);
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => {
    clearInterval(heartbeat);
    game.bus.off('message', onMessage);
  });
}

async function createGame(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const running = runningGame();
  if (running) return json(res, 409, { error: '已有一局正在进行', id: running.id });

  const body = await readBody<Partial<CreateGameRequest>>(req);
  const setup = body.setup ?? STANDARD_SETUP;
  const setupError = validateSetup(setup);
  if (setupError) return json(res, 400, { error: setupError });

  const humans: HumanSeatRequest[] = (body.humans ?? []).map((h) => ({
    name: String(h?.name ?? '').trim(),
    role: h?.role ?? 'random',
    ...(h?.avatar === undefined ? {} : { avatar: h.avatar }),
  }));
  if (humans.length > setup.length) return json(res, 400, { error: `最多 ${setup.length} 名人类玩家` });
  const nameError = validateHumanNames(humans.map((h) => h.name));
  if (nameError) return json(res, 400, { error: nameError });
  const validPrefs = new Set<string>(['random', 'good', 'evil', ...setup]);
  if (humans.some((h) => !validPrefs.has(h.role))) return json(res, 400, { error: '选择的身份不在本局配置里' });
  if (humans.some((h) => h.avatar !== undefined && !isAvatarId(h.avatar))) return json(res, 400, { error: '不存在的头像' });
  const ai = body.ai ?? DEFAULT_AI_CONFIG;
  if (!isAIConfig(ai)) return json(res, 400, { error: '不支持的模型或推理强度' });

  let game: Game;
  try {
    game = Game.create(store, { humans, setup, ai: { model: ai.model, effort: ai.effort } });
  } catch (err) {
    return json(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
  games.set(game.id, game);
  void game.run();

  const response: CreateGameResponse = {
    summary: game.summary(),
    seats: Object.entries(game.record.humanTokens).map(([seat, token]) => ({
      seat: Number(seat),
      name: game.record.players.find((p) => p.seat === Number(seat))!.name,
      token,
    })),
  };
  json(res, 201, response);
}

async function act(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  const game = games.get(id);
  if (!game || !isBusy(game)) return json(res, 404, { error: '对局未在进行' });
  const body = await readBody<{ token: string; submission: ActionSubmission }>(req);
  const seat = game.seatForToken(body.token);
  if (seat === null) return json(res, 403, { error: '凭证无效' });
  const error = game.submitHuman(seat, body.submission);
  if (error) return json(res, 400, { error });
  json(res, 200, { ok: true });
}

// 删除一局的对局记录和这局所有 AI 的会话记录，返回删掉的会话数
async function removeGame(record: GameRecord): Promise<number> {
  let sessions = 0;
  for (const sessionId of [...Object.values(record.sessions ?? {}), ...(record.debugSessions ?? [])]) {
    if (sessionId && (await deleteAISession(sessionId))) sessions++;
  }
  store.deleteGame(record.id);
  games.delete(record.id);
  return sessions;
}

// 删除一局。进行中的对局不能删
async function deleteGame(res: ServerResponse, id: string): Promise<void> {
  const loaded = games.get(id);
  if (loaded && isBusy(loaded)) return json(res, 409, { error: '进行中的对局不能删除，请先结束对局' });
  const record = loaded?.record ?? store.loadRecord(id);
  if (!record) return json(res, 404, { error: '对局不存在' });
  json(res, 200, { ok: true, sessions: await removeGame(record) });
}

// 删除全部对局，进行中的（包括正在赛后交流的）保留
async function deleteAllGames(res: ServerResponse): Promise<void> {
  const deleted: string[] = [];
  let sessions = 0;
  for (const r of store.listRecords()) {
    const loaded = games.get(r.id);
    if (loaded && isBusy(loaded)) continue;
    sessions += await removeGame(loaded?.record ?? r);
    deleted.push(r.id);
  }
  json(res, 200, { ok: true, deleted, sessions });
}

// 开启赛后交流：全 AI 对局谁都可以开，有人类的对局需要玩家凭证
async function startPostgame(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  const game = loadGame(id);
  if (!game) return json(res, 404, { error: '对局不存在' });
  const body = await readBody<{ token?: string }>(req);
  if (game.hasHumans && (!body.token || game.seatForToken(body.token) === null)) {
    return json(res, 403, { error: '只有参与这局的玩家可以开启赛后交流' });
  }
  if (!game.canStartPostgame()) return json(res, 409, { error: '只有正常结束的对局才能开启赛后交流，并且上一轮要先结束' });
  const busy = runningGame();
  if (busy) return json(res, 409, { error: '已有一局正在进行，结束后再开启赛后交流', id: busy.id });
  void game.runPostgame();
  json(res, 200, { ok: true });
}

// 赛后单独对话：参与这局的人类玩家选一名 AI，对他说一段话，AI 公开回复
async function startChat(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  const game = loadGame(id);
  if (!game) return json(res, 404, { error: '对局不存在' });
  const body = await readBody<{ token?: string; target?: unknown; text?: unknown }>(req);
  const seat = body.token ? game.seatForToken(body.token) : null;
  if (seat === null) return json(res, 403, { error: '只有参与这局的玩家可以单独对话' });
  if (!game.canStartPostgame()) return json(res, 409, { error: '只有正常结束的对局才能赛后对话，并且要等当前的发言结束' });
  const error = game.chatError(seat, body.target, body.text);
  if (error) return json(res, 400, { error });
  const busy = runningGame();
  if (busy) return json(res, 409, { error: '已有一局正在进行，结束后再来对话', id: busy.id });
  void game.runChat(seat, body.target as number, body.text as string);
  json(res, 200, { ok: true });
}

// 继续对局和调试相关的操作：全 AI 对局谁都可以，有人类的对局需要玩家凭证
function canControl(game: Game, token: string | undefined): boolean {
  return !game.hasHumans || (!!token && game.seatForToken(token) !== null);
}

// 继续一局因为服务停掉而中断的对局
async function resumeGame(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  const game = loadGame(id);
  if (!game) return json(res, 404, { error: '对局不存在' });
  const body = await readBody<{ token?: string }>(req);
  if (!canControl(game, body.token)) return json(res, 403, { error: '只有参与这局的玩家可以继续对局' });
  if (game.record.status !== 'interrupted') return json(res, 409, { error: '这局没有中断，不需要继续' });
  const busy = runningGame();
  if (busy) return json(res, 409, { error: '已有一局正在进行，结束后再继续这一局', id: busy.id });
  void game.resume();
  json(res, 200, { ok: true });
}

// 开关调试模式。开了以后本局所有人都能看到全部身份和 AI 的思考
async function setDebug(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  const game = loadGame(id);
  if (!game) return json(res, 404, { error: '对局不存在' });
  const body = await readBody<{ token?: string; on?: boolean }>(req);
  if (!canControl(game, body.token)) return json(res, 403, { error: '只有参与这局的玩家可以开关调试模式' });
  game.setDebug(!!body.on);
  json(res, 200, { ok: true });
}

// 调试模式下暂停 / 继续 AI 调用
async function setPaused(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  const game = loadGame(id);
  if (!game) return json(res, 404, { error: '对局不存在' });
  const body = await readBody<{ token?: string; paused?: boolean }>(req);
  if (!canControl(game, body.token)) return json(res, 403, { error: '只有参与这局的玩家可以暂停' });
  if (!game.record.debug && body.paused) return json(res, 409, { error: '只有调试模式下才能暂停' });
  game.setPaused(!!body.paused);
  json(res, 200, { ok: true });
}

// 调试模式下以裁判身份向某个 AI 提问（不进入游戏）
async function debugAsk(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  const game = loadGame(id);
  if (!game) return json(res, 404, { error: '对局不存在' });
  const body = await readBody<{ token?: string; seat?: unknown; question?: unknown }>(req);
  if (!canControl(game, body.token)) return json(res, 403, { error: '只有参与这局的玩家可以提问' });
  const error = game.debugAskError(body.seat, body.question);
  if (error) return json(res, 400, { error });
  void game.debugAsk(body.seat as number, body.question as string);
  json(res, 200, { ok: true });
}

async function stop(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  const game = games.get(id);
  if (!game || !isBusy(game)) return json(res, 404, { error: '对局未在进行' });
  const body = await readBody<{ token?: string }>(req);
  if (game.hasHumans && (!body.token || game.seatForToken(body.token) === null)) {
    return json(res, 403, { error: '只有参与这局的玩家可以结束对局' });
  }
  game.stop();
  json(res, 200, { ok: true });
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveStatic(res: ServerResponse, pathname: string): void {
  if (!existsSync(WEB_DIST)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('前端尚未构建：开发时请运行 npm run dev 并打开 http://localhost:5180');
    return;
  }
  let file = normalize(join(WEB_DIST, pathname));
  if (!file.startsWith(WEB_DIST) || !existsSync(file) || statSync(file).isDirectory()) {
    file = join(WEB_DIST, 'index.html');
  }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' });
  res.end(readFileSync(file));
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname;

  if (path === '/api/games' && req.method === 'GET') {
    return json(res, 200, store.listRecords().map((r) => games.get(r.id)?.summary() ?? recordSummary(r)));
  }
  if (path === '/api/games' && req.method === 'POST') return createGame(req, res);
  if (path === '/api/games' && req.method === 'DELETE') return deleteAllGames(res);

  const del = /^\/api\/games\/([\w-]+)$/.exec(path);
  if (del && req.method === 'DELETE') return deleteGame(res, del[1]);

  const m = /^\/api\/games\/([\w-]+)\/(stream|act|stop|resume|postgame|chat|debug|pause|ask)$/.exec(path);
  if (m) {
    const [, id, op] = m;
    if (op === 'stream' && req.method === 'GET') return stream(req, res, id, url.searchParams.get('token'));
    if (op === 'act' && req.method === 'POST') return act(req, res, id);
    if (op === 'stop' && req.method === 'POST') return stop(req, res, id);
    if (op === 'resume' && req.method === 'POST') return resumeGame(req, res, id);
    if (op === 'postgame' && req.method === 'POST') return startPostgame(req, res, id);
    if (op === 'chat' && req.method === 'POST') return startChat(req, res, id);
    if (op === 'debug' && req.method === 'POST') return setDebug(req, res, id);
    if (op === 'pause' && req.method === 'POST') return setPaused(req, res, id);
    if (op === 'ask' && req.method === 'POST') return debugAsk(req, res, id);
  }

  if (path.startsWith('/api/')) return json(res, 404, { error: 'not found' });
  serveStatic(res, path);
}

const server = createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error(err);
    if (!res.headersSent) json(res, 500, { error: String(err) });
  });
});

server.listen(PORT, () => {
  console.log(`Aivalon server listening on http://localhost:${PORT}`);
});
