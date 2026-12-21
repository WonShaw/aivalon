// 圆桌上用到的像素图：队长的金冠、队员的旗、投票牌、任务据点（成功插旗、失败成废墟）、马车。画法和头像一样（shared/avatars.ts）：
// 每个字符一个像素，按调色板上色，"." 透明。多帧的用来做简单的帧动画
import { BASE_PALETTE } from '../shared/avatars.ts';

export interface Sprite {
  palette: Record<string, string>;
  rows: string[];
}

const sprite = (palette: Record<string, string>, rows: string[]): Sprite => ({ palette: { ...BASE_PALETTE, ...palette }, rows });

// 出征队员的旗：潘德拉贡的红底金龙旗，两帧飘动
const BANNER_PALETTE = { p: '#8a5a2b' };
export const BANNER: Sprite[] = [
  sprite(BANNER_PALETTE, [
    'g.........',
    'prrrrrrr..',
    'prrgrrrrr.',
    'prggggrrr.',
    'prrgggrrr.',
    'prrrgrrrr.',
    'prrrrrrr..',
    'prr.rrr...',
    'pr...r....',
    'p.........',
    'p.........',
    'p.........',
  ]),
  sprite(BANNER_PALETTE, [
    'g.........',
    'prrrrrr...',
    'prrrgrrrr.',
    'prrggggrrr',
    'prrrgggrr.',
    'prrrrgrrr.',
    'prrrrrrr..',
    'pr.rrr.r..',
    'p...r.....',
    'p.........',
    'p.........',
    'p.........',
  ]),
];

// 队长的金冠：简单的一圈金色王冠，三个尖，放在头像正上方
export const CROWN = sprite({}, [
  'g...g...g',
  'gg.ggg.gg',
  'ggggggggg',
  'gwggggggg',
  'GGGGGGGGG',
]);

// 圆桌四角的火把：火苗两帧闪动。平时和正义方获胜时是橙色的火，刺杀阶段和邪恶方获胜时变红
export type TableMood = 'normal' | 'blood' | 'good' | 'evil';
const ORANGE_FLAME = { r: '#c8401c', o: '#f08a24', y: '#ffd54a', w: '#fff3c0' };
const RED_FLAME = { r: '#7a0f1a', o: '#c0242c', y: '#ff5a4a', w: '#ffc0b0' };
const FLAME: Record<TableMood, Record<string, string>> = {
  normal: ORANGE_FLAME,
  good: ORANGE_FLAME,
  blood: RED_FLAME,
  evil: RED_FLAME,
};
const TORCH_BASE = [
  '.kkkkkk.',
  '.kaaaak.',
  '..kAAk..',
  '...bb...',
  '...bb...',
  '...bb...',
  '...bb...',
  '..kaak..',
  '..kAAk..',
  '...kk...',
];
const TORCH_FLAMES = [
  ['...rr...', '..rorr..', '..royr..', '.roywor.', '.roywyr.', '..ryyr..'],
  ['....r...', '...rr...', '..rorr..', '.royyor.', '.roywor.', '..ryyr..'],
];
export function torch(mood: TableMood): Sprite[] {
  return TORCH_FLAMES.map((flame) => sprite({ b: '#6b4423', ...FLAME[mood] }, [...flame, ...TORCH_BASE]));
}

// 投票牌：赞成举剑，反对举盾（盾上一个叉）
export const VOTE_SWORD = sprite({ b: '#6b4423', h: '#7a8794', a: '#c9d1d9' }, [
  '....w....',
  '...wah...',
  '...wah...',
  '...wah...',
  '...wah...',
  '.ggggggg.',
  '....b....',
  '....b....',
  '...ggg...',
]);

export const VOTE_SHIELD = sprite({ x: '#8f1d1d' }, [
  'kkkkkkkkk',
  'kwwwwwwwk',
  'kwxwwwxwk',
  'kwwxwxwwk',
  'kwwwxwwwk',
  'kwwxwxwwk',
  'kwxwwwxwk',
  '.kwwwwwk.',
  '..kwwwk..',
  '...kkk...',
]);

// 任务牌按钮：成功是圣杯，失败是滴血的匕首
export const CARD_GRAIL = sprite({}, [
  'kkkkkkkkk',
  'kgwgggggk',
  '.kgwgggk.',
  '.kgggggk.',
  '..kgggk..',
  '...kgk...',
  '...kgk...',
  '..kgggk..',
  '.kkkkkkk.',
]);

export const CARD_DAGGER = sprite({ b: '#6b4423', h: '#7a8794', a: '#c9d1d9' }, [
  '...ggg...',
  '....b....',
  '.ggggggg.',
  '...wah...',
  '...wah...',
  '...wah...',
  '...wah...',
  '....a....',
  '....r....',
]);

// 任务据点：一座石塔
export const TOWER = sprite({ a: '#a3abb5', A: '#6b737c', d: '#3a2a1a' }, [
  '................',
  '..kkk.kkkk.kkk..',
  '..kak.kaak.kak..',
  '..kakkkaakkkak..',
  '..kaaaaaaaaaak..',
  '..kAAAAAAAAAAk..',
  '...kaaaaaaaak...',
  '...kaaakkaaak...',
  '...kaaakkaaak...',
  '...kaaaaaaaak...',
  '...kAaaaaaaAk...',
  '...kaaakkaaak...',
  '...kaakddkaak...',
  '...kaakddkaak...',
  '..kkkkkkkkkkkk..',
  '................',
]);

// 任务失败：塔被攻破，塔顶塌了半边，断口和窗里烧着火，墙上裂开。两帧，火苗交替跳动
const RUIN_PALETTE = { a: '#8a8178', A: '#4e4640', d: '#3a2a1a', f: '#ff9a3c', F: '#e0452f', y: '#ffd76a' };
const ruin = (fire: [string, string, string], win: [string, string, string]) =>
  sprite(RUIN_PALETTE, [
    '................',
    `..kkk......${fire[0]}....`,
    `..kak.kkk${fire[1]}....`,
    `..kakkkaak${fire[2]}....`,
    '..kaaaaaaak.kk..',
    '..kAAAAAAAAkAk..',
    '...kaaaaaakak...',
    `...kaaa${win[0]}aaak...`,
    `...kaaa${win[1]}aaak...`,
    '...kakaaaaaak...',
    '...kAakaaaaAk...',
    `...kaka${win[2]}aaak...`,
    '...kaakddkaak...',
    '...kaakddkaakAAk',
    '..kkkkkkkkkkkkkk',
    '................',
  ]);
export const TOWER_RUINED: Sprite[] = [
  ruin(['.', '.Ff', 'fy'], ['yf', 'FF', 'fF']),
  ruin(['F', '.fF', 'yf'], ['fy', 'fF', 'Ff']),
];

// 废墟上冒的烟
export const SMOKE = sprite({ a: '#6f6a64', A: '#8d8a84' }, ['.aa..', 'aAAa.', 'aAAAa', '.aAa.']);

// 任务成功：塔顶升起蓝旗，两帧迎风飘动
const FLAG_PALETTE = { f: '#4f8cff', F: '#9cc2ff', p: '#5a3a1a' };
export const FLAG_GOOD: Sprite[] = [
  sprite(FLAG_PALETTE, ['pff...', 'pfFff.', 'pffFff', 'pffff.', 'pff...', 'p.....', 'p.....', 'p.....']),
  sprite(FLAG_PALETTE, ['pf....', 'pfff..', 'pfFfff', 'pffFff', 'pfff..', 'p.....', 'p.....', 'p.....']),
];

// 出征的马车：两帧，车轮和马腿交替
const WAGON_PALETTE = { W: '#c9c2ad', c: '#8a5a2b', C: '#5a3a1a', h: '#a0683a', H: '#4a2c14', a: '#c9a36a', A: '#5a3a1a' };
const WAGON_TOP = [
  '..kkkkkkkkk...........',
  '.kwwwwwwwwwk..........',
  'kwwWwwWwwWwwk.....kk..',
  'kwwWwwWwwWwwk....kHhk.',
  'kwwWwwWwwWwwk...kHhhek',
  'kccccccccccckk.kHhhkk.',
  'kcCcCcCcCcCck.khhhhk..',
  'kccccccccccckkkhhhhhk.',
  '.kkkkkkkkkkk..khhhhhk.',
];
export const WAGON: Sprite[] = [
  sprite(WAGON_PALETTE, [
    ...WAGON_TOP,
    '.kak....kak...khk.khk.',
    'kaAak..kaAak..khk.khk.',
    '.kak....kak...kk..kk..',
  ]),
  sprite(WAGON_PALETTE, [
    ...WAGON_TOP,
    '.kAk....kAk...hk...hk.',
    'kAaAk..kAaAk.khk..khk.',
    '.kAk....kAk..kk...kk..',
  ]),
];
