#!/usr/bin/env node
/**
 * 지난 글이 앞에 붙을 때 보던 글이 가만히 있는가 — 장면과 판정 (#5641). 화면은 measure/olderHold.tsx 다.
 *
 *   node measure/older-hold.mjs run --udid <시뮬레이터> --metro <포트> --out <폴더> [--set still|film|hand|rest|time] [--only <이름 일부>] [--times N]
 *       이 작업 폴더의 Metro 가 떠 있고 디버그 앱이 깔려 있어야 한다. simctl 과 Maestro 는 모두 --udid 하나만 부른다(다른 시뮬레이터는 건드리지 않는다).
 *   node measure/older-hold.mjs judge <폴더>          적어 둔 기록으로 다시 판정한다.
 *
 *   still  멈춰 있을 때 붙는다: 만나는 모양 × 채널 · 1:1 × 보던 자리(0 · 60 · 100 · 320 · 1,000pt). 옛 쪽을 두 번 이어 붙인다. 마지막 쪽 · 얇은 쪽도 본다.
 *   film   그 가운데 몇을 영상으로 찍어, 붙는 동안의 모든 장에서 가만히 있는지 본다.
 *   hand   진짜 손가락(Maestro)이 쓸어 올리는 중에 붙는다. 영상의 이웃한 두 장을 맞대어 되돌아오거나 튄 만큼을 센다(ffmpeg 가 있어야 한다).
 *   rest   하던 일: 새 글 · 「최신으로」 · 안 읽은 곳 · 글로 가기 · 보내기 · 자판 · 짧은 대화 · 줄어든 글.
 *   time   한 쪽이 붙을 때 자바스크립트 실과 화면 실이 멈춘 시간(가운데 값).
 *
 * 통과: 보던 글의 아래 끝이 2pt 안(still), 거꾸로 가거나 앞뒤와 동떨어진 장이 없다(hand), 앉을 자리에 앉는다(rest). 하나라도 어기거나 못 재면 끝 코드 1.
 */
import {execFile, execFileSync, spawn} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const APP = 'app.momo.ios';
const HOLD_PT = 2;
/** 맨 위의 고무줄이 돌아올 때 한 장에 가는 거리와 이어서 가는 거리. 목록이 튀면 한 장에 백 pt 넘게 간다. */
const BOUNCE_PT = 12;
const BOUNCE_RUN_PT = 60;
const LEAP_PT = 30;
/** 끝에 앉은 새 글의 아래 끝이 서는 높이(아이폰 17: 입력창 바로 위). */
const END_FOOT = [700, 790];
const [mode, ...rest] = process.argv.slice(2);
const flag = (name, otherwise) => (rest.includes('--' + name) ? rest[rest.indexOf('--' + name) + 1] : otherwise);

// ---- 장면 ----------------------------------------------------------------------------------------------------------------

/** 한 자리에 앉아 옛 쪽을 받는다. 멀리(1,000pt)는 맨 위에서 부르고 내려온 뒤에 받는 느린 쪽이다. */
const sit = (at, ask) => [['go', at > 350 ? 0 : at], ['asked', ask], ...(at > 350 ? [['go', at]] : []), ['wait', 1500], ['pick']];
/** 붙으면 1001번 줄이 없어지는 모양은 그 아래의 살아남는 글로 잰다. */
const survivor = kind => (kind === 'fold' || kind === 'deleted' || kind === 'hidden' ? [['hold', 1003]] : []);
const still = (kind, dm, at) => ({
  id: [kind, dm ? 'dm' : 'ch', at].join('-'), kind, dm, set: 'still', asks: 2,
  steps: [...sit(at, 1), ...survivor(kind), ['read', 'one-before'], ['attach'], ['read', 'one-after'], ['wait', 300], ...sit(at, 2), ['read', 'two-before'], ['attach'], ['read', 'two-after']],
});
/** 마지막 쪽: rows 개만 붙고 「앞에 더 없음」이 같은 커밋에 선다. */
const last = (rows, at) => ({id: ['last' + rows, 'ch', at].join('-'), kind: 'turn', set: 'still', asks: 1, steps: [...sit(at, 1), ['read', 'before'], ['last', rows], ['read', 'after']]});
/** 얇은 쪽: 붙어도 맨 위 근처라 다음 쪽이 곧바로 이어 붙는다. */
const thin = at => ({id: 'thin-ch-' + at, kind: 'thin', set: 'still', steps: [...sit(at, 1), ['read', 'before'], ['auto', 150], ['wait', 5000], ['read', 'after']]});
const PLACES = [0, 60, 100, 320, 1000];
const STILL = [
  ...['turn', 'newday', 'join', 'reply', 'media', 'card'].flatMap(kind => [false, true].flatMap(dm => PLACES.map(at => still(kind, dm, at)))),
  ...['unread', 'fold', 'deleted', 'hidden', 'tall'].flatMap(kind => [0, 100].map(at => still(kind, false, at))),
  ...[0, 60, 100].flatMap(at => [last(7, at), last(0, at), thin(at)]),
];
/** 같은 장면을 영상으로 찍어 붙는 동안의 모든 장을 본다. */
const FILM = [['turn', 0], ['join', 60], ['card', 0], ['turn', 320]].map(([kind, at]) => ({
  id: ['film', kind, at].join('-'), kind, set: 'film', film: true, steps: [...sit(at, 1), ['say', 'HOLD'], ['wait', 300], ['attach'], ['wait', 400], ['say', '']],
}));
/** 올려서 부르고 맨 아래로 돌아와 있을 때 붙는다. few 는 첫 쪽이 짧은 방이다. */
const tail = [['go', 200], ['asked', 1], ['end'], ['wait', 1500]];
const HOLD = [['say', 'HOLD'], ['wait', 300], ['attach'], ['wait', 400], ['say', '']];
FILM.push(
  {id: 'film-few-tail', kind: 'few', set: 'film', film: true, steps: [...tail, ...HOLD]},
  // 긴 방은 아직 0 이 아니다: 53pt 흔들렸다 제자리로 온다(#5641 전에는 대화 전체가 지나갔다). 더 커지면 빨갛다.
  {id: 'film-turn-tail', kind: 'turn', set: 'film', film: true, most: 60, steps: [...tail, ...HOLD]},
  // 두 번째 쪽이 붙는 동안. 안 읽은 곳 구분선이 맨 앞의 줄 수를 바꾼다.
  {id: 'film-unread-0-two', kind: 'unread', set: 'film', film: true, steps: [...sit(0, 1), ['attach'], ['wait', 300], ...sit(0, 2), ['say', 'HOLD'], ['wait', 300], ['attach'], ['wait', 2500], ['say', '']]},
);

const up = (ms, times, from = 30, to = 78) => Array.from({length: times}, () => ({from, to, ms}));
const hand = (id, kind, delay, swipes, more = {}) => ({
  id: 'hand-' + id, kind, set: 'hand', swipes, ...more,
  steps: [['auto', delay], ['say', 'READY'], ['flag', 'moved'], ['wait', 1500], ['read', 'end']],
});
const HAND = [
  hand('fling-day', 'turn', 150, up(120, 9)),
  hand('fling-join', 'join', 150, up(120, 9)),
  hand('fling-newday', 'newday', 150, up(120, 9)),
  hand('fling-late', 'turn', 1000, up(120, 9)),
  // 옛 쪽마다 보이는 글이 둘뿐이라 두 쪽 · 세 쪽이 연달아 붙는다.
  hand('fling-thin', 'thin', 150, up(120, 7)),
  // 보이는 글이 하나뿐인 방: 당겨야 부르고, 고무줄이 다 돌아온 뒤에 붙는다.
  // 화면 대부분이 빈 바탕에서 글로 바뀌므로 그 글이 있는 띠만 견준다. 길게 당겼다 놓으므로 고무줄이 돌아오는 거리도 길다.
  hand('pull-solo', 'solo', 1800, up(700, 1, 40, 62), {band: [660, 760], bounce: 100}),
  hand('drag-day', 'turn', 150, up(900, 16, 28, 74)),
  hand('drag-late-dm', 'join', 1000, up(900, 16, 28, 74), {dm: true}),
];

const ARRIVE = [['arrive', 3], ['wait', 900]];
/** 가장 새 글이 입력창 바로 위에 보이는가. */
const END = [['newest'], ['read', 'end']];
const REST = [
  // 맨 아래: 새 글 셋을 따라간다.
  {id: 'tail-arrive', kind: 'turn', steps: [...ARRIVE, ...END], want: 'end'},
  // 위를 읽는 중: 새 글이 와도 그대로이고 「최신으로」가 선다.
  {id: 'read-arrive', kind: 'turn', steps: [['go', 1000], ['wait', 1500], ['pick'], ['read', 'before'], ...ARRIVE, ['read', 'still']], want: 'still'},
  {id: 'read-arrive-after-older', kind: 'join', steps: [...sit(0, 1), ['attach'], ['pick'], ['read', 'before'], ...ARRIVE, ['read', 'still']], want: 'still'},
  {id: 'latest-pill', kind: 'turn', steps: [...sit(0, 1), ['attach'], ['say', 'READY'], ['flag', 'moved'], ['wait', 1500], ...END], tap: 'jump-latest', want: 'end'},
  {id: 'latest-then-older', kind: 'join', steps: [...sit(0, 1), ['attach'], ['say', 'READY'], ['flag', 'moved'], ['wait', 1500], ...ARRIVE, ...sit(60, 2), ['attach'], ['read', 'end']], tap: 'jump-latest', want: 'held'},
  {id: 'unread-pill', kind: 'unread', steps: [['say', 'READY'], ['flag', 'moved'], ['wait', 1800], ['pick'], ['read', 'top']], tap: 'jump-unread', want: 'top'},
  {id: 'send-far', kind: 'turn', steps: [...sit(0, 1), ['attach'], ['send'], ['wait', 2500], ...END], want: 'end'},
  // 멀리서 보내는 동안 줄 수가 바뀐 방에서도, 그 뒤의 옛 쪽은 가만히 붙고 새 글은 그려진다.
  {id: 'send-then-older', kind: 'join', steps: [['go', 1000], ['wait', 300], ['send'], ['arrive', 1], ['wait', 2500], ...ARRIVE, ...sit(60, 1), ['attach'], ['read', 'end']], want: 'held'},
  {id: 'send-then-arrive', kind: 'turn', steps: [['go', 1000], ['wait', 300], ['send'], ['wait', 2500], ...ARRIVE, ...END], want: 'end'},
  {id: 'jump-near', kind: 'turn', steps: [['jump', 1020], ['wait', 2200], ['hold', 1020], ['read', 'middle']], want: 'middle'},
  {id: 'jump-older', kind: 'turn', steps: [['seek', 930], ['wait', 3000], ['hold', 930], ['read', 'middle']], want: 'middle'},
  {id: 'jump-older-from-top', kind: 'newday', steps: [...sit(0, 1), ['attach'], ['seek', 830], ['wait', 3000], ['hold', 830], ['read', 'middle']], want: 'middle'},
  {id: 'keyboard', kind: 'turn', steps: [['keyboard', true], ['wait', 1500], ['read', 'up'], ['keyboard', false], ['wait', 1500], ...END], want: 'end'},
  {id: 'short-arrive', kind: 'turn', dm: true, held: 2, steps: [...ARRIVE, ...ARRIVE, ...END], want: 'end'},
  // 짧은 대화에서 구분선이 걷혀 앞쪽 줄 수가 바뀐 뒤에도 새 글이 그려진다.
  {id: 'short-seen-arrive', kind: 'brief', dm: true, held: 9, steps: [['seen'], ['wait', 900], ['arrive', 1], ['wait', 900], ...END], want: 'end'},
  // 옛 쪽이 붙어도 화면을 못 채우는 방: 옮길 것이 없어 스크롤 보고가 안 온다. 그 뒤의 새 글도 그려진다.
  {id: 'sparse-older-arrive', kind: 'sparse', dm: true, steps: [['ask'], ['wait', 600], ['attach'], ['arrive', 1], ['wait', 900], ...END], want: 'end'},
  // 자판이 올라와 창이 좁을 때 붙고, 자판이 내려가 다시 화면을 못 채우게 된 방.
  {id: 'sparse-keyboard-older', kind: 'sparse', dm: true, steps: [['keyboard', true], ['wait', 1500], ['ask'], ['wait', 600], ['attach'], ['arrive', 1], ['wait', 900], ['read', 'up'], ['keyboard', false], ['wait', 1500], ['arrive', 1], ['wait', 900], ...END], want: 'end'},
  // 옛 쪽이 붙어 길어졌다가 그 글이 줄어 다시 화면을 못 채우게 된 방.
  {id: 'bulge-shrink-arrive', kind: 'bulge', dm: true, steps: [['ask'], ['wait', 600], ['attach'], ['shrink', 1000], ['wait', 1200], ['arrive', 1], ['wait', 900], ...END], want: 'end'},
  // 부르지 않은 글이 끼어드는 둘: 첫 쪽보다 새 글이 먼저 온 방, 뿌리 뒤로 옛 답글이 들어오는 스레드. 끝에 앉은 채로 있고 그 뒤의 새 글도 그려진다.
  ...[['head-late', 'turn', 1], ['head-late-some', 'turn', 12], ['thread-fill-short', 'rooted', 4], ['thread-fill-long', 'rooted', 30]].map(([id, kind, held]) => ({
    id, kind, held, steps: [['end'], ['newest'], ['attach'], ['wait', 600], ['arrive', 1], ['wait', 900], ...END], want: 'end',
  })),
  // 부른 쪽이 안 온 채로 맨 위 글이 줄어들어도 위에 빈 띠가 남지 않는다.
  {id: 'shrink-at-top', kind: 'tall', steps: [...sit(0, 1), ['miss'], ['wait', 300], ['shrink', 1001], ['wait', 700], ['read', 'still']], want: 'zero'},
  {id: 'shrink-above', kind: 'turn', steps: [['go', 1000], ['wait', 1500], ['pick'], ['read', 'before'], ['shrink', 1003], ['wait', 600], ['read', 'still']], want: 'still', pill: true},
].map(job => ({...job, set: 'rest'}));

const TIME = ['turn', 'newday'].map(kind => ({...still(kind, false, 100), id: 'time-' + kind, set: 'time', clock: true}));
TIME.push({id: 'time-few', kind: 'few', set: 'time', clock: true, asks: 1, steps: [...tail, ['pick'], ['attach']]});

// ---- 돌리기 --------------------------------------------------------------------------------------------------------------

const sleep = ms => new Promise(done => setTimeout(done, ms));
const median = list => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];

/** 손가락. 표식이 READY 가 되면 쓸거나 누른다. */
function flow(job) {
  const moves = (job.swipes ?? []).map(s => '- swipe:\n    start: 50%, ' + s.from + '%\n    end: 50%, ' + s.to + '%\n    duration: ' + s.ms + '\n').join('');
  const tap = job.tap ? '- tapOn:\n    id: "' + job.tap + '"\n' : '';
  return 'appId: ' + APP + '\n---\n- extendedWaitUntil:\n    visible:\n      text: "READY"\n    timeout: 60000\n' + moves + tap;
}

async function run() {
  const udid = flag('udid');
  const metro = flag('metro');
  const out = path.resolve(flag('out', 'measure/out/older-hold'));
  if (!udid || !metro) throw new Error('--udid 와 --metro 가 있어야 한다');
  const set = flag('set', 'still');
  const only = flag('only', '');
  const times = Number(flag('times', set === 'time' ? 5 : 1));
  const all = {still: STILL, film: FILM, hand: HAND, rest: REST, time: TIME}[set];
  const jobs = Array.from({length: times}, (_, turn) => all.filter(job => only.split(',').some(part => job.id.includes(part))).map(job => ({...job, id: times > 1 ? job.id + '#' + (turn + 1) : job.id}))).flat();
  if (jobs.length === 0) throw new Error('고른 장면이 없다');
  fs.mkdirSync(path.join(out, 'shots'), {recursive: true});
  const log = path.join(out, set + '.jsonl');
  fs.writeFileSync(log, '');
  const simctl = (...args) => execFileSync('xcrun', ['simctl', ...args], {stdio: ['ignore', 'pipe', 'ignore']});
  const raised = new Set();
  let at = -1;
  let done = 0;
  let film = null;
  let moved = 0;

  const start = async job => {
    raised.clear();
    if (job.set !== 'hand' && !job.tap && !job.film) return;
    const file = path.join(out, 'hand.yaml');
    fs.writeFileSync(file, flow(job));
    if (job.set === 'hand' || job.film) {
      const mp4 = path.join(out, job.id + '.mp4');
      fs.rmSync(mp4, {force: true});
      film = spawn('xcrun', ['simctl', 'io', udid, 'recordVideo', '--codec', 'h264', '--force', mp4], {stdio: 'ignore'});
    }
    if (job.film) return;
    const maestro = process.env.MAESTRO ?? path.join(os.homedir(), '.maestro/bin/maestro');
    moved += 1;
    const mine = moved;
    execFile(maestro, ['--device', udid, 'test', '--debug-output', path.join(out, 'maestro'), '--flatten-debug-output', file], {timeout: 180_000}, error => {
      if (error) fs.appendFileSync(log, JSON.stringify({kind: 'maestro', job: job.id, error: String(error.message).slice(0, 400)}) + '\n');
      if (mine === moved) raised.add('moved');
    });
  };
  const server = http.createServer((request, response) => {
    let raw = '';
    request.on('data', chunk => (raw += chunk));
    request.on('end', async () => {
      const body = raw === '' ? {} : JSON.parse(raw);
      let answer = true;
      if (request.url === '/job') {
        at += 1;
        const job = jobs[at];
        if (job) {
          await start(job);
          answer = {id: job.id, kind: job.kind, dm: job.dm, held: job.held, steps: job.steps};
        } else answer = null;
      } else if (request.url === '/flag') answer = raised.has(body.name);
      else if (request.url === '/read') {
        if (!jobs[at].clock) simctl('io', udid, 'screenshot', path.join(out, 'shots', body.job.replace('#', '-') + '-' + body.tag + '.png'));
      } else if (request.url === '/done') {
        if (film !== null) {
          film.kill('SIGINT');
          await new Promise(over => film.on('exit', over));
          film = null;
        }
        fs.appendFileSync(log, JSON.stringify({...body, scene: body.kind, kind: 'done'}) + '\n');
        done += 1;
        process.stdout.write(done + '/' + jobs.length + ' ' + body.job + '\n');
      }
      response.end(JSON.stringify(answer));
    });
  });
  await new Promise(ready => server.listen(0, '127.0.0.1', ready));
  try {
    simctl('terminate', udid, APP);
  } catch {
    // 안 떠 있었다.
  }
  simctl('launch', udid, APP, '-momoMeasure', flag('scheme', 'LIGHT') === 'LIGHT' ? 'LIGHT-OLDER-HOLD' : 'OLDER-HOLD', '-RCT_jsLocation', '127.0.0.1:' + metro, '-momoGapSink', '127.0.0.1:' + server.address().port, ...(flag('extra', '') === '' ? [] : flag('extra').split(' ')));
  let quiet = 0;
  let seen = -1;
  while (done < jobs.length) {
    await sleep(1000);
    quiet = seen === done ? quiet + 1 : 0;
    seen = done;
    if (at < 0 && quiet > 60) throw new Error('1분 동안 앱이 부르지 않았다. 앱 화면에 빨간 오류가 섰거나 Metro 가 안 떠 있다');
    if (quiet > 240) throw new Error('네 분 동안 끝난 장면이 없다: ' + jobs[at]?.id);
  }
  server.close();
  simctl('terminate', udid, APP);
}

// ---- 영상: 이웃한 두 장이 얼마나 밀렸나 -------------------------------------------------------------------------------------

const ffmpeg = (file, filter) =>
  execFileSync('ffmpeg', ['-v', 'quiet', '-i', file, '-fps_mode', 'passthrough', '-vf', filter, '-f', 'rawvideo', '-'], {maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'ignore']});

/** `b` 가 `a` 보다 몇 칸 아래에 있나. 목록이 보이는 칸(top ~ bottom)만 본다. 맞는 자리가 없으면 null. */
function shift(a, b, width, top, bottom, reach) {
  let best = {d: 0, cost: Infinity};
  let flat = 0;
  for (let d = -reach; d <= reach; d += 1) {
    const from = Math.max(top, top + d);
    const to = Math.min(bottom, bottom + d);
    if (to - from < (bottom - top) * 0.35) continue;
    let sum = 0;
    for (let y = from; y < to; y += 2) for (let x = 0; x < width; x += 1) sum += Math.abs(b[y * width + x] - a[(y - d) * width + x]);
    const cost = sum / (((to - from) / 2) * width);
    if (cost < best.cost) best = {d, cost};
    if (d === 0) flat = cost;
  }
  return best.cost > 6 && best.cost > flat * 0.6 ? null : best.d;
}

/** 영상을 1pt = 1칸의 회색 띠(폭 24칸)로 풀어 이웃한 장끼리 맞댄다. 칸마다 낱말이 달라 세로로 맞댈 수 있다. 준비 표식이 흰 장만 센다. */
function film(file, top, bottom) {
  const width = 24;
  const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-show_entries', 'packet=pts_time', '-of', 'json', file], {maxBuffer: 1 << 28}));
  const height = Math.round(probe.streams[0].height / 3);
  const times = probe.packets.map(p => Number(p.pts_time)).sort((a, b) => a - b);
  const gray = ffmpeg(file, 'scale=' + width + ':' + height + ':flags=area,format=gray');
  const marks = ffmpeg(file, 'crop=60:20:6:8,scale=2:1:flags=area,format=rgb24');
  const at = i => gray.subarray(i * width * height, (i + 1) * width * height);
  const rows = [];
  for (let i = 1; i < gray.length / (width * height); i += 1) {
    const [r, g, b, ready] = marks.subarray(i * 6, i * 6 + 4);
    if (ready < 128) continue;
    const page = MARKS.indexOf((r > 128 ? 'r' : '') + (g > 128 ? 'g' : '') + (b > 128 ? 'b' : ''));
    if (page < 0) continue; // 앱이 켜지는 흰 화면
    rows.push({t: times[i], dt: times[i] - times[i - 1], page, d: at(i).equals(at(i - 1)) ? 0 : shift(at(i - 1), at(i), width, top, bottom, 520)});
  }
  return rows;
}
/** 화면 왼쪽 위 표식의 색 차례(measure/olderHold.tsx 의 `MARKS`): 붙은 쪽 수를 여섯으로 나눈 나머지. */
const MARKS = ['r', 'g', 'b', 'rg', 'rb', 'gb'];

// ---- 판정 ----------------------------------------------------------------------------------------------------------------

function judge(out, set) {
  const file = path.join(out, set + '.jsonl');
  const records = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(r => r.kind === 'done');
  let bad = 0;
  const say = (ok, id, text) => {
    if (!ok) bad += 1;
    console.log((ok ? 'PASS  ' : 'FAIL  ') + id.padEnd(30) + text);
  };
  if (records.length === 0) say(false, set, '기록이 없다');
  for (const r of records) {
    const scene = [...STILL, ...FILM, ...HAND, ...REST, ...TIME].find(job => job.id === r.job.replace(/#\d+$/, ''));
    const tags = Object.fromEntries(r.readings.map(x => [x.tag, x]));
    const end = tags.end;
    const left = end && end.content - end.offset - end.view;
    const asks = r.marks.filter(m => m.what === 'asked').length;
    const pages = r.marks.filter(m => m.what === 'attach').length;
    if (set === 'still' || set === 'time') {
      const moves = r.attached.map(x => x.moved);
      if (tags.before && tags.after) moves.push(tags.before.foot === null || tags.after.foot === null ? null : Math.round((tags.after.foot - tags.before.foot) * 100) / 100);
      const ok = moves.length > 0 && moves.every(m => m !== null && Math.abs(m) <= HOLD_PT);
      // 다시 부르지 않는다: 한 번 올라갈 때 한 번이다.
      say(ok && (scene.asks === undefined || asks === scene.asks), r.job, '밀림 ' + moves.join(' · ') + 'pt   부름 ' + asks + ' · 붙음 ' + pages + '   멈춤 js ' + r.attached.map(x => x.jsGap).join(' · ') + 'ms 화면 ' + r.attached.map(x => x.uiGap).join(' · ') + 'ms');
    } else if (set === 'film') {
      const rows = film(path.join(out, r.job + '.mp4'), Math.ceil(r.headBottom) + 30, 730);
      fs.writeFileSync(path.join(out, r.job + '.rows.json'), JSON.stringify(rows));
      const worst = rows.reduce((most, x) => (x.d === null || Math.abs(x.d) > Math.abs(most) ? x.d ?? Infinity : most), 0);
      const seen = new Set(rows.map(x => x.page)).size;
      say(seen === 2 && Math.abs(worst) <= (scene.most ?? HOLD_PT), r.job, '장 ' + rows.length + '   한 장에 가장 크게 밀린 양 ' + worst + 'pt   움직인 장 ' + rows.filter(x => x.d !== 0).length);
    } else if (set === 'rest') {
      const before = tags.before;
      if (scene.want === 'end') say(end.foot !== null && r.attached.every(x => x.moved !== null && Math.abs(x.moved) <= HOLD_PT) && Math.abs(left) <= 1 && end.foot > END_FOOT[0] && end.foot < END_FOOT[1] && !end.pill, r.job, '끝까지 ' + left.toFixed(1) + 'pt   새 글의 아래 끝 ' + end.foot + 'pt');
      else if (scene.want === 'still') say(Math.abs(tags.still.foot - before.foot) <= HOLD_PT && tags.still.pill === true, r.job, '밀림 ' + (tags.still.foot - before.foot).toFixed(1) + 'pt   최신으로 ' + tags.still.pill);
      else if (scene.want === 'zero') say(tags.still.offset === 0, r.job, '민 양 ' + tags.still.offset + 'pt');
      else if (scene.want === 'top') say(tags.top.seq === 1001 && tags.top.y > r.headBottom - 2 && tags.top.y < r.headBottom + 90, r.job, '첫 안 읽은 글이 머리 밑 ' + (tags.top.y - r.headBottom).toFixed(1) + 'pt');
      else if (scene.want === 'middle') {
        const middle = (tags.middle.y + tags.middle.foot) / 2;
        say(tags.middle.y !== null && middle > 250 && middle < 600, r.job, '가운데가 ' + middle.toFixed(0) + 'pt');
      } else if (scene.want === 'held') say(asks === pages && r.attached.every(x => x.moved !== null && Math.abs(x.moved) <= HOLD_PT), r.job, '밀림 ' + r.attached.map(x => x.moved).join(' · ') + 'pt   부름 ' + asks + ' · 붙음 ' + pages);
    } else if (set === 'hand') {
      const rows = film(path.join(out, r.job + '.mp4'), ...(scene.band ?? [Math.ceil(r.headBottom) + 30, 730]));
      fs.writeFileSync(path.join(out, r.job + '.rows.json'), JSON.stringify(rows));
      const lost = rows.filter(x => x.d === null).length;
      const back = Math.min(0, ...rows.map(x => x.d ?? 0));
      // 이어서 거꾸로 간 거리. 맨 위의 고무줄이 돌아오는 만큼이다.
      let run = 0;
      const backRun = rows.reduce((most, x) => {
        run = (x.d ?? 0) > 0 ? 0 : run - (x.d ?? 0);
        return Math.max(most, run);
      }, 0);
      // 손과 관성은 이웃한 장끼리 비슷하게 간다. 세 장에 간 거리가 앞 세 장 · 뒤 세 장보다 훌쩍 크면 목록이 튄 것이다(한 장씩 견주면 녹화가 같은 장을 두 번 담은 것까지 센다).
      const gone = i => rows.slice(Math.max(0, i - 1), i + 2).reduce((sum, x) => sum + Math.abs(x.d ?? 0), 0);
      const leaps = rows.filter((x, i) => i > 3 && i < rows.length - 4 && Math.abs(x.d ?? 0) > LEAP_PT && gone(i) > 2 * Math.max(gone(i - 3), gone(i + 3)) + LEAP_PT);
      say(rows.length > 0 && pages > 0 && asks === pages && lost === 0 && back >= -BOUNCE_PT && backRun <= (scene.bounce ?? BOUNCE_RUN_PT) && leaps.length === 0, r.job, '부름 ' + asks + ' · 붙음 ' + pages + '   거꾸로 한 장에 ' + -back + 'pt · 이어서 ' + backRun + 'pt   튐 ' + leaps.map(x => x.d + 'pt').join(' · ') + '   못 맞댄 장 ' + lost + '/' + rows.length);
    }
  }
  if (set === 'time') {
    const name = r => r.job.replace(/#\d+$/, '');
    for (const id of new Set(records.map(name))) {
      const mine = records.filter(r => name(r) === id).flatMap(r => r.attached);
      console.log('      ' + id.padEnd(18) + ' 가운데 값  js ' + median(mine.map(x => x.jsGap)) + 'ms   화면 ' + median(mine.map(x => x.uiGap)) + 'ms   (' + mine.length + '번)');
    }
  }
  console.log(bad === 0 ? 'RESULT: PASS ' + records.length + '장면' : 'RESULT: FAIL ' + bad + '/' + records.length + '장면');
  return bad === 0 ? 0 : 1;
}

if (mode === 'run') {
  await run();
  process.exit(judge(path.resolve(flag('out', 'measure/out/older-hold')), flag('set', 'still')));
} else if (mode === 'judge') process.exit(judge(path.resolve(rest[0]), flag('set', 'still')));
else {
  console.error('usage: node measure/older-hold.mjs run|judge …');
  process.exit(2);
}
