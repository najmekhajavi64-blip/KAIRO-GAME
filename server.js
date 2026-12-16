
"use strict";

const express = require("express");
const http = require("http");
const crypto = require("crypto");
const path = require("path");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e6 });

const PORT = process.env.PORT || 3000;
const rooms = new Map();

const GAMES = {
  tic_tac_toe: ["دوز حرفه‌ای", 2],
  connect_four: ["چهار در یک خط", 2],
  gomoku: ["پنج‌تایی", 2],
  reversi: ["اتللو", 2],
  dots_boxes: ["نقطه‌بازی", 2],
  battleship: ["نبرد دریایی", 2],
  air_hockey: ["ایرهاکی", 2],
  ping_pong: ["پینگ‌پنگ", 2],
  ludo: ["منچ", 4],
  math_race: ["مسابقه ریاضی", 4],
  bowling: ["بولینگ", 4],
  car_race: ["مسابقه ماشین", 4],
  tank_battle: ["نبرد تانک‌ها", 4],
  memory_cards: ["حافظه تصویری", 4],
  reaction: ["واکنش سریع", 4]
};

const rand = n => crypto.randomBytes(n).toString("hex");
const clean = (v, n = 24) =>
  String(v || "").replace(/[<>]/g, "").trim().slice(0, n);
const valid = (n, max) => Number.isInteger(n) && n >= 0 && n < max;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const random = (a, b) => Math.random() * (b - a) + a;

function code() {
  let c;
  do c = rand(3).slice(0, 6).toUpperCase();
  while (rooms.has(c));
  return c;
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}

function checkPassword(password, salt, hash) {
  if (!salt || !hash) return false;
  const a = Buffer.from(hashPassword(password, salt), "hex");
  const b = Buffer.from(hash, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

app.use(express.static(path.join(__dirname, "public")));

app.get("/api/status", (_, res) => {
  res.json({
    online: true,
    rooms: rooms.size,
    games: Object.keys(GAMES).length
  });
});

function publicRoom(r) {
  return {
    code: r.code,
    game: r.game,
    gameName: GAMES[r.game][0],
    hostId: r.hostId,
    status: r.status,
    visibility: r.visibility,
    hasPassword: !!r.passwordHash,
    mode: r.mode,
    difficulty: r.difficulty,
    maxPlayers: GAMES[r.game][1],
    players: r.players.map(p => ({
      id: p.id,
      name: p.name,
      connected: p.connected,
      isAI: !!p.isAI
    }))
  };
}

function publicRooms() {
  return [...rooms.values()]
    .filter(r =>
      r.visibility === "public" &&
      r.status === "waiting" &&
      r.players.some(p => !p.isAI)
    )
    .map(publicRoom);
}

function publishPublicRooms() {
  io.emit("public-rooms-update", publicRooms());
}

function publish(r) {
  io.to(r.code).emit("room-update", publicRoom(r));
  publishPublicRooms();
}

function clearRoomTimers(r) {
  if (!r.timers) return;
  for (const timer of r.timers) clearTimeout(timer);
  r.timers.clear();
  r.mathTimer = null;
  r.aiTimer = null;
}

function roomTimer(r, fn, ms) {
  if (!r.timers) r.timers = new Set();

  const timer = setTimeout(() => {
    r.timers.delete(timer);
    if (rooms.get(r.code) === r && r.status === "playing" && !r.state?.over) {
      fn();
    }
  }, ms);

  r.timers.add(timer);
  return timer;
}

function cancelTimer(r, timer) {
  if (!timer) return;
  clearTimeout(timer);
  r.timers?.delete(timer);
}

function end(r, winner) {
  if (!r.state || r.state.over) return;

  r.state.over = true;
  r.state.winner = winner || null;
  r.status = "finished";
  clearRoomTimers(r);
  publishState(r);
  publish(r);
}

function next(r) {
  const ids = r.players.map(p => p.id);
  const i = ids.indexOf(r.state.turn);
  r.state.turn = ids[(i + 1 + ids.length) % ids.length];
}

function nextActive(r, current) {
  const s = r.state;
  for (let step = 1; step <= r.players.length; step++) {
    const i = (current + step) % r.players.length;
    if (!s.finished || !s.finished[i]) {
      s.turn = r.players[i].id;
      return;
    }
  }
}

function base(r) {
  return {
    turn: r.players[0].id,
    over: false,
    winner: null,
    moves: 0,
    scores: r.players.map(() => 0)
  };
}

function initialState(r) {
  const b = base(r);
  const count = r.players.length;

  switch (r.game) {
    case "tic_tac_toe":
      return { ...b, board: Array(9).fill(null) };

    case "connect_four":
      return { ...b, board: Array(42).fill(null) };

    case "gomoku":
      return { ...b, board: Array(225).fill(null) };

    case "reversi": {
      const board = Array(64).fill(null);
      board[27] = "W";
      board[28] = "B";
      board[35] = "B";
      board[36] = "W";
      return { ...b, board };
    }

    case "dots_boxes":
      return { ...b, h: [], v: [], boxes: Array(25).fill(null) };

    case "battleship":
      return {
        ...b,
        phase: "place",
        boards: r.players.map(() => ({ ships: [], shots: [] })),
        placed: r.players.map(() => false),
        shipLengths: [5, 4, 3]
      };

    case "ludo":
      return {
        ...b,
        pieces: r.players.map(() => [-1, -1, -1, -1]),
        dice: null,
        rolled: false,
        consecutiveSixes: r.players.map(() => 0)
      };

    case "math_race":
      return {
        ...b,
        question: null,
        questionNo: 0,
        answered: [],
        questionEndsAt: null
      };

    case "bowling":
      return {
        ...b,
        frames: r.players.map(() =>
          Array.from({ length: 10 }, () => [])
        ),
        frame: r.players.map(() => 0),
        finished: r.players.map(() => false)
      };

    case "memory_cards": {
      const deck = Array.from({ length: 16 }, (_, i) => Math.floor(i / 2));
      for (let i = deck.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [deck[i], deck[j]] = [deck[j], deck[i]];
      }
      return {
        ...b,
        cards: deck.map(value => ({ value, open: false, done: false })),
        flips: [],
        matched: 0,
        resolving: false,
        resolvingPlayer: null
      };
    }

    case "reaction":
      return {
        ...b,
        phase: "waiting",
        startedAt: null,
        results: [],
        falseStarts: []
      };

    case "car_race":
      return {
        ...b,
        positions: r.players.map(() => 0),
        lanes: r.players.map((_, i) => i % 3),
        obstacles: Array.from({ length: 15 }, () => ({
          x: random(15, 100),
          lane: Math.floor(Math.random() * 3)
        })),
        crashed: r.players.map(() => false),
        crashUntil: r.players.map(() => 0)
      };

    case "tank_battle":
      return {
        ...b,
        tanks: r.players.map((_, i) => ({
          x: 12 + i * 76 / Math.max(1, count - 1),
          y: i % 2 ? 80 : 20,
          hp: 3,
          angle: i % 2 ? 180 : 0
        })),
        bullets: []
      };

    case "air_hockey":
    case "ping_pong":
      return {
        ...b,
        paddles: r.players.map(() => 50),
        ball: {
          x: 50,
          y: 50,
          vx: Math.random() > 0.5 ? 0.55 : -0.55,
          vy: Math.random() > 0.5 ? 0.7 : -0.7
        },
        goal: 5
      };

    default:
      return b;
  }
}

function findPlayer(socket) {
  const d = socket.data.room;
  if (!d) return null;

  const r = rooms.get(d.code);
  if (!r) return null;

  const i = r.players.findIndex(p => p.id === d.playerId);
  if (i < 0) return null;

  return { r, p: r.players[i], i };
}

function safeStateFor(r, index) {
  const state = structuredClone(r.state);

  if (r.game === "battleship" && state?.boards) {
    state.boards = state.boards.map((board, i) => ({
      ships: i === index ? [...board.ships] : [],
      shots: board.shots.map(q => ({ ...q }))
    }));
  }

  return state;
}

function publishState(r) {
  for (let i = 0; i < r.players.length; i++) {
    const p = r.players[i];
    if (p.isAI || !p.socketId) continue;

    io.to(p.socketId).emit("game-state", {
      room: publicRoom(r),
      state: safeStateFor(r, i)
    });
  }
}

function lineWin(board, w, h, x, y, mark, needed) {
  for (const [dx, dy] of [[1,0],[0,1],[1,1],[1,-1]]) {
    let count = 1;
    for (const sign of [-1, 1]) {
      let xx = x + dx * sign;
      let yy = y + dy * sign;
      while (
        xx >= 0 && xx < w && yy >= 0 && yy < h &&
        board[yy * w + xx] === mark
      ) {
        count++;
        xx += dx * sign;
        yy += dy * sign;
      }
    }
    if (count >= needed) return true;
  }
  return false;
}

const DIRECTIONS = [
  [1,0],[-1,0],[0,1],[0,-1],
  [1,1],[1,-1],[-1,1],[-1,-1]
];

function reversiFlips(board, n, mark) {
  if (!valid(n, 64) || board[n]) return [];
  const enemy = mark === "B" ? "W" : "B";
  const x = n % 8;
  const y = Math.floor(n / 8);
  const flips = [];

  for (const [dx, dy] of DIRECTIONS) {
    let xx = x + dx, yy = y + dy;
    const line = [];

    while (
      xx >= 0 && xx < 8 && yy >= 0 && yy < 8 &&
      board[yy * 8 + xx] === enemy
    ) {
      line.push(yy * 8 + xx);
      xx += dx;
      yy += dy;
    }

    if (
      line.length && xx >= 0 && xx < 8 &&
      yy >= 0 && yy < 8 && board[yy * 8 + xx] === mark
    ) flips.push(...line);
  }
  return flips;
}

function reversiLegal(board, mark) {
  return board.some((v, i) => !v && reversiFlips(board, i, mark).length);
}

function finishReversi(r) {
  const s = r.state;
  const b = s.board.filter(v => v === "B").length;
  const w = s.board.filter(v => v === "W").length;
  s.scores = [b, w];
  end(r, b === w ? null : r.players[b > w ? 0 : 1].id);
}

function bowlingComplete(frames, f) {
  const rolls = frames[f];
  if (!rolls) return false;
  if (f < 9) {
    if (!rolls.length) return false;
    return rolls[0] === 10 || rolls.length === 2;
  }
  if (rolls.length < 2) return false;
  if (rolls[0] === 10) return rolls.length === 3;
  if (rolls[0] + rolls[1] === 10) return rolls.length === 3;
  return rolls.length === 2;
}

function bowlingScore(frames) {
  const rolls = frames.flat();
  let score = 0, i = 0;

  for (let f = 0; f < 10; f++) {
    if (i >= rolls.length) break;

    if (f < 9 && rolls[i] === 10) {
      score += 10 + (rolls[i + 1] || 0) + (rolls[i + 2] || 0);
      i++;
    } else if (f < 9) {
      const a = rolls[i] || 0;
      const b = rolls[i + 1] || 0;
      score += a + b === 10
        ? 10 + (rolls[i + 2] || 0)
        : a + b;
      i += 2;
    } else {
      score += (rolls[i] || 0) + (rolls[i + 1] || 0) + (rolls[i + 2] || 0);
    }
  }
  return score;
}

function makeMathQuestion() {
  const x = 1 + Math.floor(Math.random() * 20);
  const y = 1 + Math.floor(Math.random() * 20);
  const type = Math.floor(Math.random() * 3);
  if (type === 0) return { text: `${x} + ${y}`, answer: x + y };
  if (type === 1) return { text: `${x} × ${y}`, answer: x * y };
  const high = Math.max(x, y), low = Math.min(x, y);
  return { text: `${high} − ${low}`, answer: high - low };
}

function startMathQuestion(r) {
  const s = r.state;
  if (s.over || r.status !== "playing") return;

  const q = makeMathQuestion();
  s.question = { text: q.text, answer: q.answer };
  s.answered = [];
  s.questionNo++;
  s.questionEndsAt = Date.now() + 12000;
  publishState(r);

  if (r.mathTimer) cancelTimer(r, r.mathTimer);
  r.mathTimer = roomTimer(r, () => {
    r.mathTimer = null;
    if (!s.question || s.over) return;
    s.question = null;
    s.questionEndsAt = null;
    publishState(r);
    scheduleMathQuestion(r, 1200);
  }, 12000);

  scheduleMathBots(r);
}

function scheduleMathQuestion(r, delay = 1000) {
  if (r.mathTimer) cancelTimer(r, r.mathTimer);
  r.mathTimer = roomTimer(r, () => {
    r.mathTimer = null;
    startMathQuestion(r);
  }, delay);
}

function finishMemory(r) {
  const s = r.state;
  const max = Math.max(...s.scores);
  const winners = s.scores.map((v, i) => v === max ? i : -1).filter(i => i >= 0);
  end(r, winners.length === 1 ? r.players[winners[0]].id : null);
}

function ludoGlobal(index, progress) {
  const offsets = [0, 13, 26, 39];
  return (offsets[index] + progress - 1 + 52) % 52;
}

const SAFE_LUDO = new Set([0,8,13,21,26,34,39,47]);

function ludoCanMove(r, index, piece, dice) {
  const pos = r.state.pieces[index][piece];
  if (pos === 57) return false;
  if (pos === -1) return dice === 6;
  return pos + dice <= 57;
}

function ludoMove(r, index, piece) {
  const s = r.state;
  const dice = s.dice;
  const old = s.pieces[index][piece];
  const nextPos = old === -1 ? 1 : old + dice;
  s.pieces[index][piece] = nextPos;

  if (nextPos >= 1 && nextPos <= 51) {
    const landing = ludoGlobal(index, nextPos);
    if (!SAFE_LUDO.has(landing)) {
      for (let j = 0; j < r.players.length; j++) {
        if (j === index) continue;
        for (let k = 0; k < 4; k++) {
          const enemyPos = s.pieces[j][k];
          if (
            enemyPos >= 1 && enemyPos <= 51 &&
            ludoGlobal(j, enemyPos) === landing
          ) s.pieces[j][k] = -1;
        }
      }
    }
  }

  s.rolled = false;
  s.dice = null;

  if (s.pieces[index].every(v => v === 57)) {
    end(r, r.players[index].id);
    return;
  }

  if (dice === 6) s.turn = r.players[index].id;
  else next(r);
}

/* منطق اصلی بازی‌ها */

function doAction(r, p, index, a) {
  const s = r.state, g = r.game;
  if (!a || typeof a !== "object" || Array.isArray(a)) return "حرکت نامعتبر است.";
  if (s.over) return "بازی تمام شده است.";

  const turnGames = [
    "tic_tac_toe","connect_four","gomoku","reversi",
    "dots_boxes","battleship","ludo","bowling","memory_cards"
  ];

  if (
    turnGames.includes(g) &&
    s.turn !== p.id &&
    !(g === "battleship" && s.phase === "place")
  ) return "نوبت تو نیست.";

  if (g === "tic_tac_toe") {
    const n = Number(a.index);
    if (!valid(n, 9) || s.board[n]) return "خانه نامعتبر است.";
    const mark = index === 0 ? "X" : "O";
    s.board[n] = mark;
    s.moves++;
    if (lineWin(s.board,3,3,n%3,Math.floor(n/3),mark,3)) end(r,p.id);
    else if (s.board.every(Boolean)) end(r,null);
    else next(r);
  }

  else if (g === "connect_four") {
    const col = Number(a.col);
    if (!valid(col,7)) return "ستون نامعتبر است.";
    let row = -1;
    for (let y=5;y>=0;y--) if (!s.board[y*7+col]) { row=y; break; }
    if (row<0) return "ستون پر است.";
    const mark = index===0 ? "R":"Y";
    s.board[row*7+col]=mark;
    s.moves++;
    if (lineWin(s.board,7,6,col,row,mark,4)) end(r,p.id);
    else if (s.board.every(Boolean)) end(r,null);
    else next(r);
  }

  else if (g === "gomoku") {
    const n=Number(a.index);
    if (!valid(n,225)||s.board[n]) return "خانه نامعتبر است.";
    const mark=index===0?"B":"W";
    s.board[n]=mark;
    s.moves++;
    if(lineWin(s.board,15,15,n%15,Math.floor(n/15),mark,5)) end(r,p.id);
    else if(s.board.every(Boolean)) end(r,null);
    else next(r);
  }

  else if (g === "reversi") {
    const n=Number(a.index), mark=index===0?"B":"W";
    const flips=reversiFlips(s.board,n,mark);
    if(!flips.length) return "حرکت قانونی نیست.";
    s.board[n]=mark;
    flips.forEach(i=>s.board[i]=mark);
    s.moves++;
    const enemy=mark==="B"?"W":"B";
    if(reversiLegal(s.board,enemy)) next(r);
    else if(reversiLegal(s.board,mark)) s.turn=p.id;
    else finishReversi(r);
    if(!s.over&&s.board.every(Boolean)) finishReversi(r);
  }

  else if (g === "dots_boxes") {
    const kind=a.kind,n=Number(a.edge);
    if(!["h","v"].includes(kind)||!valid(n,30)) return "خط نامعتبر است.";
    const list=kind==="h"?s.h:s.v;
    if(list.includes(n)) return "این خط قبلاً رسم شده است.";
    list.push(n);
    let gained=0;
    for(let y=0;y<5;y++) for(let x=0;x<5;x++) {
      const k=y*5+x;
      if(s.boxes[k]) continue;
      const top=y*6+x,bottom=(y+1)*6+x,left=y*5+x,right=left+1;
      if(s.h.includes(top)&&s.h.includes(bottom)&&s.v.includes(left)&&s.v.includes(right)) {
        s.boxes[k]=p.id;
        s.scores[index]++;
        gained++;
      }
    }
    if(!gained) next(r);
    if(s.boxes.every(Boolean)) {
      const max=Math.max(...s.scores);
      const winners=s.scores.map((v,i)=>v===max?i:-1).filter(i=>i>=0);
      end(r,winners.length===1?r.players[winners[0]].id:null);
    }
  }

  else if (g === "battleship") {
    const b=s.boards[index];

    if(s.phase==="place"&&a.type==="place") {
      if(s.placed[index]) return "ناوگان تو کامل شده است.";
      const lengths=s.shipLengths;
      const shipNo=b.ships.length===0?0:b.ships.length===5?1:b.ships.length===9?2:-1;
      const len=lengths[shipNo];
      const cells=Array.isArray(a.cells)?a.cells.map(Number):[];
      if(!len||cells.length!==len||cells.some(n=>!valid(n,100))) return "تعداد خانه‌های کشتی اشتباه است.";
      if(new Set(cells).size!==len||cells.some(n=>b.ships.includes(n))) return "کشتی‌ها نباید هم‌پوشانی داشته باشند.";
      const sorted=[...cells].sort((x,y)=>x-y);
      const horizontal=sorted.every((v,i)=>i===0||(v%10!==0&&v===sorted[i-1]+1));
      const vertical=sorted.every((v,i)=>i===0||v===sorted[i-1]+10);
      if(!horizontal&&!vertical) return "کشتی باید مستقیم و متوالی باشد.";
      b.ships.push(...sorted);
      if(b.ships.length===12) s.placed[index]=true;
      if(s.placed.every(Boolean)) { s.phase="fire"; s.turn=r.players[0].id; }
    }

    else if(s.phase==="fire"&&a.type==="fire") {
      if(s.turn!==p.id) return "نوبت شلیک تو نیست.";
      const targetIndex=(index+1)%r.players.length;
      const target=s.boards[targetIndex],cell=Number(a.cell);
      if(!valid(cell,100)||target.shots.some(q=>q.cell===cell)) return "این خانه قبلاً هدف قرار گرفته است.";
      const hit=target.ships.includes(cell);
      target.shots.push({cell,hit});
      if(target.ships.every(v=>target.shots.some(q=>q.cell===v&&q.hit))) end(r,p.id);
      else next(r);
    } else return "حرکت در این مرحله مجاز نیست.";
  }

  else if (g === "ludo") {
    if(a.type==="roll") {
      if(s.rolled) return "تاس قبلاً ریخته شده است.";
      s.dice=1+Math.floor(Math.random()*6);
      s.rolled=true;
      s.consecutiveSixes[index]=s.dice===6?s.consecutiveSixes[index]+1:0;
      if(s.consecutiveSixes[index]>=3) {
        s.rolled=false;s.dice=null;s.consecutiveSixes[index]=0;next(r);
        return null;
      }
      const possible=[0,1,2,3].some(piece=>ludoCanMove(r,index,piece,s.dice));
      if(!possible) {
        const rolled=s.dice;s.rolled=false;s.dice=null;
        if(rolled!==6) next(r);
      }
    } else if(a.type==="move") {
      if(!s.rolled) return "اول تاس بریز.";
      const piece=Number(a.piece);
      if(!valid(piece,4)||!ludoCanMove(r,index,piece,s.dice)) return "این مهره قابل حرکت نیست.";
      ludoMove(r,index,piece);
    } else return "حرکت نامعتبر است.";
  }

  else if (g === "math_race") {
    if(a.type==="new-question") {
      if(p.id!==r.hostId) return "فقط میزبان می‌تواند سؤال جدید شروع کند.";
      if(s.question) return "سؤال فعلی هنوز تمام نشده است.";
      startMathQuestion(r);
    } else if(a.type==="answer") {
      if(!s.question||s.answered.includes(p.id)) return "پاسخ قابل ثبت نیست.";
      const value=Number(a.value);
      if(!Number.isFinite(value)) return "پاسخ نامعتبر است.";
      s.answered.push(p.id);
      if(value===s.question.answer) {
        s.scores[index]++;
        s.question=null;s.questionEndsAt=null;
        if(s.scores[index]>=5) end(r,p.id);
        else scheduleMathQuestion(r,1000);
      } else if(s.answered.length===r.players.filter(x=>!x.isAI||true).length) {
        s.question=null;s.questionEndsAt=null;
        scheduleMathQuestion(r,1000);
      }
    } else return "حرکت نامعتبر است.";
  }

  else if (g === "bowling") {
    if(a.type!=="roll") return "حرکت نامعتبر است.";
    if(s.finished[index]) return "بازی تو تمام شده است.";
    const f=s.frame[index],frame=s.frames[index][f];
    if(!frame||bowlingComplete(s.frames[index],f)) return "این فریم تمام شده است.";
    let remaining;
    if(f===9&&frame.length>=2&&(frame[0]===10||frame[0]+frame[1]===10)) remaining=10;
    else if(frame.length===0||frame[0]===10) remaining=10;
    else remaining=10-frame.reduce((sum,v)=>sum+v,0);
    const pins=Math.floor(Math.random()*(remaining+1));
    frame.push(pins);
    s.scores[index]=bowlingScore(s.frames[index]);
    if(bowlingComplete(s.frames[index],f)) {
      if(f===9)s.finished[index]=true;
      else s.frame[index]++;
      if(s.finished.every(Boolean)) {
        const max=Math.max(...s.scores);
        const winners=s.scores.map((v,i)=>v===max?i:-1).filter(i=>i>=0);
        end(r,winners.length===1?r.players[winners[0]].id:null);
      } else nextActive(r,index);
    }
  }

  else if (g === "memory_cards") {
    if(s.resolving) return "کمی صبر کن.";
    const n=Number(a.index);
    if(!valid(n,16)) return "کارت نامعتبر است.";
    const c=s.cards[n];
    if(c.done||c.open||s.flips.length>=2) return "این کارت قابل انتخاب نیست.";
    c.open=true;s.flips.push(n);
    if(s.flips.length===2) {
      const [x,y]=s.flips;
      s.resolving=true;s.resolvingPlayer=p.id;
      const matched=s.cards[x].value===s.cards[y].value;
      if(matched) {
        s.cards[x].done=true;s.cards[y].done=true;
        s.scores[index]++;s.matched++;
      }
      publishState(r);
      roomTimer(r,()=>{
        if(!matched) { s.cards[x].open=false;s.cards[y].open=false;next(r); }
        s.flips=[];s.resolving=false;s.resolvingPlayer=null;
        if(s.matched===8) finishMemory(r);
        else { publishState(r); scheduleAI(r); }
      },1200);
    }
  }

  else if (g === "reaction") {
    if(a.type==="start") {
      if(p.id!==r.hostId) return "فقط میزبان شروع می‌کند.";
      if(s.phase==="countdown"||s.phase==="go") return "این دور در حال اجراست.";
      s.phase="countdown";s.startedAt=Date.now()+random(2000,5000);
      s.results=[];s.falseStarts=[];
      publishState(r);
      roomTimer(r,()=>{
        if(s.phase!=="countdown") return;
        s.phase="go";s.startedAt=Date.now();publishState(r);
        scheduleReactionBots(r);
      },s.startedAt-Date.now());
    } else if(a.type==="hit") {
      if(s.phase==="countdown") {
        if(!s.falseStarts.includes(p.id)) s.falseStarts.push(p.id);
        if(s.falseStarts.length===r.players.length) end(r,null);
        publishState(r);
        return "زودتر از چراغ زدی!";
      }
      if(s.phase!=="go") return "هنوز دور شروع نشده است.";
      if(s.results.some(v=>v.id===p.id)||s.falseStarts.includes(p.id)) return "پاسخت قبلاً ثبت شده است.";
      s.results.push({id:p.id,ms:Math.max(0,Date.now()-s.startedAt)});
      if(s.results.length+s.falseStarts.length===r.players.length) {
        const fastest=[...s.results].sort((a,b)=>a.ms-b.ms)[0];
        end(r,fastest?fastest.id:null);
      }
    } else return "حرکت نامعتبر است.";
  }

  else if (g === "car_race") {
    if(a.type!=="control") return "حرکت نامعتبر است.";
    const lane=Number(a.lane),amount=clamp(Number(a.value)||0,0,5);
    if(!valid(lane,3)||amount<=0) return "حرکت نامعتبر است.";
    if(s.crashed[index]&&Date.now()<s.crashUntil[index]) return "ماشین هنوز در حال بازیابی است.";
    s.crashed[index]=false;s.lanes[index]=lane;
    const old=s.positions[index],target=Math.min(100,old+amount);
    const obstacle=s.obstacles.find(o=>o.lane===lane&&o.x>=old-1&&o.x<=target+2);
    if(obstacle) {
      s.crashed[index]=true;s.crashUntil[index]=Date.now()+1200;
      s.positions[index]=Math.max(old,obstacle.x-1);
      return "به مانع برخورد کردی!";
    }
    s.positions[index]=target;
    if(target>=100) end(r,p.id);
  }

  else if (g === "tank_battle") {
    if(a.type!=="control") return "حرکت نامعتبر است.";
    const t=s.tanks[index];
    if(t.hp<=0) return "تانک تو نابود شده است.";
    const dx=clamp(Number(a.dx)||0,-5,5),dy=clamp(Number(a.dy)||0,-5,5);
    if(dx||dy) {
      const nx=clamp(t.x+dx,3,97),ny=clamp(t.y+dy,3,97);
      const collision=s.tanks.some((o,j)=>j!==index&&o.hp>0&&Math.hypot(o.x-nx,o.y-ny)<7);
      if(!collision){t.x=nx;t.y=ny;}
      t.angle=Math.atan2(dy,dx)*180/Math.PI;
    }
    if(a.fire) {
      if(t.lastShot&&Date.now()-t.lastShot<500) return "کمی صبر کن.";
      t.lastShot=Date.now();
      const rad=t.angle*Math.PI/180;
      s.bullets.push({
        owner:index,
        x:t.x+Math.cos(rad)*3,
        y:t.y+Math.sin(rad)*3,
        vx:Math.cos(rad)*2.8,
        vy:Math.sin(rad)*2.8,
        life:45
      });
    }
  }

  else if (g === "air_hockey" || g === "ping_pong") {
    if(a.type!=="control") return "حرکت نامعتبر است.";
    const v=Number(a.value);
    if(!Number.isFinite(v)) return "موقعیت نامعتبر است.";
    s.paddles[index]=clamp(v,5,95);
  }

  return null;
}

/* شبیه‌سازی بازی‌های بلادرنگ */

function resetBall(ball,direction) {
  ball.x=50;ball.y=50;
  ball.vx=(Math.random()>0.5?1:-1)*0.55;
  ball.vy=direction*0.7;
}

function simulateSports(r) {
  const s=r.state,ball=s.ball;
  ball.x+=ball.vx;ball.y+=ball.vy;

  if(ball.x<3||ball.x>97){ball.x=clamp(ball.x,3,97);ball.vx*=-1;}

  if(ball.y<=8&&ball.vy<0) {
    if(Math.abs(ball.x-s.paddles[0])<13) {
      ball.y=9;ball.vy=Math.abs(ball.vy);
      ball.vx+=(ball.x-s.paddles[0])*0.025;
    } else {s.scores[1]++;resetBall(ball,1);}
  }

  if(ball.y>=92&&ball.vy>0) {
    if(Math.abs(ball.x-s.paddles[1])<13) {
      ball.y=91;ball.vy=-Math.abs(ball.vy);
      ball.vx+=(ball.x-s.paddles[1])*0.025;
    } else {s.scores[0]++;resetBall(ball,-1);}
  }

  ball.vx=clamp(ball.vx,-1.8,1.8);
  if(Math.abs(ball.vy)<0.35) ball.vy=ball.vy<0?-0.35:0.35;

  if(s.scores.some(v=>v>=s.goal)) {
    const max=Math.max(...s.scores);
    const winners=s.scores.map((v,i)=>v===max?i:-1).filter(i=>i>=0);
    end(r,winners.length===1?r.players[winners[0]].id:null);
  }
}

function simulateTanks(r) {
  const s=r.state;
  for(const bullet of s.bullets) {
    if(bullet.life<=0) continue;
    bullet.x+=bullet.vx;bullet.y+=bullet.vy;bullet.life--;
    for(let i=0;i<s.tanks.length;i++) {
      if(i===bullet.owner||s.tanks[i].hp<=0) continue;
      const t=s.tanks[i];
      if(Math.hypot(t.x-bullet.x,t.y-bullet.y)<4) {
        t.hp--;bullet.life=0;
        if(t.hp<=0) {
          const alive=s.tanks.map((v,n)=>v.hp>0?n:-1).filter(n=>n>=0);
          if(alive.length===1) end(r,r.players[alive[0]].id);
          else if(alive.length===0) end(r,null);
        }
        break;
      }
    }
  }
  s.bullets=s.bullets.filter(b=>b.life>0&&b.x>=0&&b.x<=100&&b.y>=0&&b.y<=100);
}

function simulateCars(r) {
  for(const obstacle of r.state.obstacles) obstacle.x-=0.035;
  r.state.obstacles=r.state.obstacles.filter(o=>o.x>-5);
}

/* هوش مصنوعی */

function difficultyDelay(r) {
  return r.difficulty==="hard" ? 350 :
    r.difficulty==="medium" ? 800 : 1350;
}

function aiAccuracy(r) {
  return r.difficulty==="hard" ? 0.96 :
    r.difficulty==="medium" ? 0.78 : 0.58;
}

function aiMove(r, ai, index, action) {
  if (!r || r.status!=="playing" || r.state?.over) return;
  if (!r.players[index]?.isAI) return;
  const error=doAction(r,ai,index,action);
  if(!error) publishState(r);
}

function aiPick(r, choices) {
  if (!choices.length) return null;
  if (r.difficulty==="easy") return choices[Math.floor(Math.random()*choices.length)];
  if (r.difficulty==="medium") return choices[Math.floor(Math.random()*Math.min(choices.length,Math.max(1,Math.ceil(choices.length*.65))) )];
  return choices[0];
}

function aiLineMove(r,index) {
  const s=r.state,g=r.game;
  const mark=g==="tic_tac_toe"?(index===0?"X":"O"):
    g==="connect_four"?(index===0?"R":"Y"):(index===0?"B":"W");
  const enemy=g==="tic_tac_toe"?(mark==="X"?"O":"X"):
    g==="connect_four"?(mark==="R"?"Y":"R"):(mark==="B"?"W":"B");
  const size=g==="tic_tac_toe"?9:g==="connect_four"?7:225;
  const candidates=[];

  if(g==="connect_four") {
    for(let col=0;col<7;col++) {
      let row=-1;
      for(let y=5;y>=0;y--) if(!s.board[y*7+col]){row=y;break;}
      if(row>=0) candidates.push({col,row,n:row*7+col});
    }
  } else {
    for(let i=0;i<size;i++) if(!s.board[i]) candidates.push({n:i});
  }

  if(!candidates.length)return null;

  function wins(c,m) {
    const board=s.board.slice();
    board[c.n]=m;
    if(g==="tic_tac_toe") return lineWin(board,3,3,c.n%3,Math.floor(c.n/3),m,3);
    if(g==="connect_four") return lineWin(board,7,6,c.col,c.row,m,4);
    return lineWin(board,15,15,c.n%15,Math.floor(c.n/15),m,5);
  }

  let choice=candidates.find(c=>wins(c,mark));
  if(!choice) choice=candidates.find(c=>wins(c,enemy));

  if(!choice) {
    const center=g==="tic_tac_toe"?4:g==="connect_four"?3:112;
    candidates.sort((a,b)=>Math.abs(a.n-center)-Math.abs(b.n-center));
    choice=aiPick(r,candidates);
  }

  if(g==="connect_four")return {col:choice.col};
  return {index:choice.n};
}

function aiAction(r,index) {
  const ai=r.players[index],s=r.state,g=r.game;
  if(!ai||!ai.isAI||!s||s.over)return;

  if(["tic_tac_toe","connect_four","gomoku"].includes(g)) {
    if(s.turn!==ai.id)return;
    const a=aiLineMove(r,index);
    if(a) aiMove(r,ai,index,a);
    return;
  }

  if(g==="reversi") {
    if(s.turn!==ai.id)return;
    const mark=index===0?"B":"W";
    const moves=[];
    for(let n=0;n<64;n++) {
      const flips=reversiFlips(s.board,n,mark);
      if(flips.length)moves.push({index:n,score:flips.length+( [0,7,56,63].includes(n)?20:0 )});
    }
    moves.sort((a,b)=>b.score-a.score);
    const m=aiPick(r,moves);
    if(m)aiMove(r,ai,index,{index:m.index});
    return;
  }

  if(g==="dots_boxes") {
    if(s.turn!==ai.id)return;
    const choices=[];
    for(let kind of ["h","v"])for(let n=0;n<30;n++) {
      const list=kind==="h"?s.h:s.v;
      if(!list.includes(n))choices.push({kind,edge:n});
    }
    const safe=choices.filter(a=>{
      const h=s.h.slice(),v=s.v.slice();
      (a.kind==="h"?h:v).push(a.edge);
      let completes=0,three=0;
      for(let y=0;y<5;y++)for(let x=0;x<5;x++){
        const k=y*5+x;if(s.boxes[k])continue;
        const top=y*6+x,bottom=(y+1)*6+x,left=y*5+x,right=left+1;
        const count=[h.includes(top),h.includes(bottom),v.includes(left),v.includes(right)].filter(Boolean).length;
        if(count===4)completes++;
        if(count===3)three++;
      }
      return {a,completes,three};
    });
    safe.sort((a,b)=>b.completes-a.completes||a.three-b.three);
    const choice=aiPick(r,safe);
    if(choice)aiMove(r,ai,index,choice.a);
    return;
  }

  if(g==="battleship") {
    if(s.phase==="place") {
      if(s.placed[index])return;
      const len=s.shipLengths[s.boards[index].ships.length===0?0:s.boards[index].ships.length===5?1:2];
      let cells=[];
      for(let attempt=0;attempt<100;attempt++) {
        const horizontal=Math.random()>.5;
        const x=Math.floor(Math.random()*(horizontal?11-len:10));
        const y=Math.floor(Math.random()*(horizontal?10:11-len));
        const candidate=Array.from({length:len},(_,i)=>(y+(horizontal?0:i))*10+x+(horizontal?i:0));
        if(candidate.every(n=>!s.boards[index].ships.includes(n))){cells=candidate;break;}
      }
      if(cells.length)aiMove(r,ai,index,{type:"place",cells});
      return;
    }
    if(s.phase==="fire"&&s.turn===ai.id) {
      const target=s.boards[(index+1)%r.players.length];
      const used=new Set(target.shots.map(x=>x.cell));
      const choices=Array.from({length:100},(_,i)=>i).filter(i=>!used.has(i));
      if(choices.length)aiMove(r,ai,index,{type:"fire",cell:choices[Math.floor(Math.random()*choices.length)]});
    }
    return;
  }

  if(g==="ludo") {
    if(s.turn!==ai.id)return;
    if(!s.rolled) {
      aiMove(r,ai,index,{type:"roll"});
      if(!s.rolled)return;
    }
    const pieces=[0,1,2,3].filter(p=>ludoCanMove(r,index,p,s.dice));
    if(pieces.length) {
      pieces.sort((a,b)=>s.pieces[index][b]-s.pieces[index][a]);
      const pick=aiPick(r,pieces);
      aiMove(r,ai,index,{type:"move",piece:pick});
    }
    return;
  }

  if(g==="bowling") {
    if(s.turn!==ai.id)return;
    aiMove(r,ai,index,{type:"roll"});
    return;
  }

  if(g==="memory_cards") {
    if(s.turn!==ai.id||s.resolving)return;
    if(!ai.memory)ai.memory={};
    const available=s.cards.map((c,i)=>({c,i})).filter(x=>!x.c.done&&!x.c.open);
    const known=Object.entries(ai.memory).find(([value,positions])=>
      positions.length>=2&&positions.some(n=>!s.cards[n].done&&!s.cards[n].open)
    );
    let pick;
    if(s.flips.length===1) {
      const first=s.flips[0],value=s.cards[first].value;
      pick=available.find(x=>x.c.value===value)?.i;
    }
    if(pick===undefined&&known)pick=available.find(x=>x.c.value===Number(known[0]))?.i;
    if(pick===undefined&&available.length)pick=available[Math.floor(Math.random()*available.length)].i;
    if(pick!==undefined) {
      const value=s.cards[pick].value;
      ai.memory[value]=[...(ai.memory[value]||[]),pick];
      aiMove(r,ai,index,{index:pick});
    }
    return;
  }

  if(g==="math_race") {
    if(!s.question||s.answered.includes(ai.id))return;
    const answer=s.question.answer;
    const correct=Math.random()<aiAccuracy(r);
    const value=correct?answer:answer+Math.floor(random(-5,6));
    roomTimer(r,()=>{
      if(s.question&&!s.answered.includes(ai.id)) {
        const err=doAction(r,ai,index,{type:"answer",value});
        if(!err)publishState(r);
      }
    },difficultyDelay(r)+Math.random()*800);
    return;
  }

  if(g==="reaction")return;

  if(g==="car_race") {
    if(s.crashed[index]&&Date.now()<s.crashUntil[index])return;
    const lane=s.lanes[index];
    const lanes=[0,1,2].sort((a,b)=>{
      const danger=x=>s.obstacles.filter(o=>o.lane===x&&o.x>s.positions[index]&&o.x<s.positions[index]+18).length;
      return danger(a)-danger(b);
    });
    const target=lanes[0];
    aiMove(r,ai,index,{type:"control",lane:target,value:2.5});
    return;
  }

  if(g==="tank_battle") {
    const t=s.tanks[index];
    if(!t||t.hp<=0)return;
    const enemies=s.tanks.map((x,i)=>({x,i})).filter(x=>x.i!==index&&x.x.hp>0);
    if(!enemies.length)return;
    const target=enemies.sort((a,b)=>Math.hypot(a.x.x-t.x,a.x.y-t.y)-Math.hypot(b.x.x-t.x,b.x.y-t.y))[0].x;
    const dx=target.x-t.x,dy=target.y-t.y;
    const distance=Math.hypot(dx,dy);
    if(distance>20)aiMove(r,ai,index,{type:"control",dx:clamp(dx*.08,-3,3),dy:clamp(dy*.08,-3,3)});
    else aiMove(r,ai,index,{type:"control",fire:true});
    return;
  }

  if(g==="air_hockey"||g==="ping_pong") {
    const target=s.ball.x;
    aiMove(r,ai,index,{type:"control",value:target});
  }
}

function scheduleAI(r) {
  if(!r||r.status!=="playing"||r.state?.over)return;
  if(r.aiTimer)return;

  const aiIndex=r.players.findIndex((p,i)=>p.isAI&&
    (p.id===r.state.turn||["math_race","car_race","tank_battle","air_hockey","ping_pong"].includes(r.game))
  );
  if(aiIndex<0)return;

  r.aiTimer=roomTimer(r,()=>{
    r.aiTimer=null;
    aiAction(r,aiIndex);
    if(!r.state?.over)scheduleAI(r);
  },difficultyDelay(r));
}

function scheduleMathBots(r) {
  if(r.game!=="math_race"||!r.state.question)return;
  r.players.forEach((p,i)=>{
    if(!p.isAI)return;
    const delay=difficultyDelay(r)+Math.random()*1000;
    roomTimer(r,()=>{
      if(!r.state.question||r.state.answered.includes(p.id))return;
      const correct=Math.random()<aiAccuracy(r);
      const answer=r.state.question.answer;
      const value=correct?answer:answer+Math.floor(random(-4,5));
      const err=doAction(r,p,i,{type:"answer",value});
      if(!err)publishState(r);
    },delay);
  });
}

function scheduleReactionBots(r) {
  r.players.forEach((p,i)=>{
    if(!p.isAI)return;
    const delay=difficultyDelay(r)+Math.random()*500;
    roomTimer(r,()=>{
      if(r.state.phase!=="go"||r.state.results.some(x=>x.id===p.id))return;
      r.state.results.push({id:p.id,ms:Date.now()-r.state.startedAt});
      if(r.state.results.length+r.state.falseStarts.length===r.players.length) {
        const fastest=[...r.state.results].sort((a,b)=>a.ms-b.ms)[0];
        end(r,fastest?.id||null);
      } else publishState(r);
    },delay);
  });
}

/* حلقه شبیه‌سازی */

setInterval(()=>{
  for(const r of rooms.values()) {
    if(r.status!=="playing"||!r.state||r.state.over)continue;
    if(r.game==="air_hockey"||r.game==="ping_pong") {
      simulateSports(r);
      publishState(r);
    } else if(r.game==="tank_battle") {
      simulateTanks(r);
      publishState(r);
    } else if(r.game==="car_race") {
      simulateCars(r);
      publishState(r);
    }
    if(r.players.some(p=>p.isAI)) {
      if(r.game==="air_hockey"||r.game==="ping_pong"||r.game==="tank_battle"||r.game==="car_race") {
        r.players.forEach((p,i)=>{if(p.isAI)aiAction(r,i);});
      } else scheduleAI(r);
    }
  }
},100);

/* مدیریت اتاق‌ها */

io.on("connection",socket=>{
  socket.emit("server-ready",{games:GAMES,publicRooms:publicRooms()});

  socket.on("get-public-rooms",()=>{
    socket.emit("public-rooms-update",publicRooms());
  });

  socket.on("create-room",data=>{
    if(socket.data.room)return;

    const g=clean(data?.game,40);
    const name=clean(data?.playerName);
    const visibility=data?.visibility==="private"?"private":"public";
    const mode=data?.mode==="ai"?"ai":"multi";
    const difficulty=["easy","medium","hard"].includes(data?.difficulty)?data.difficulty:"medium";
    const password=clean(data?.password,64);

    if(!GAMES[g]||!name) {
      return socket.emit("room-error",{message:"نام یا بازی نامعتبر است."});
    }

    if(visibility==="private"&&!password) {
      return socket.emit("room-error",{message:"برای اتاق خصوصی رمز وارد کن."});
    }

    const c=code(),pid=rand(12);
    const salt=rand(16);
    const r={
      code:c,game:g,hostId:pid,
      players:[{
        id:pid,name,connected:true,socketId:socket.id,isAI:false
      }],
      status:"waiting",state:null,
      visibility,mode,difficulty,
      passwordSalt:visibility==="private"?salt:null,
      passwordHash:visibility==="private"?hashPassword(password,salt):null,
      timers:new Set(),mathTimer:null,aiTimer:null
    };

    if(mode==="ai") {
      const total=GAMES[g][1];
      for(let i=1;i<total;i++) {
        r.players.push({
          id:"AI_"+rand(5),
          name:["KAIRO Bot","KAIRO Pro","KAIRO Master"][i-1]||"KAIRO AI",
          connected:true,isAI:true
        });
      }
    }

    rooms.set(c,r);
    socket.join(c);
    socket.data.room={code:c,playerId:pid};

    socket.emit("room-created",{playerId:pid,room:publicRoom(r)});
    publish(r);
  });

  socket.on("join-room",data=>{
    if(socket.data.room)return;

    const c=clean(data?.code,8).toUpperCase();
    const name=clean(data?.playerName);
    const r=rooms.get(c);

    if(!r)return socket.emit("room-error",{message:"اتاق پیدا نشد."});
    if(r.status!=="waiting")return socket.emit("room-error",{message:"بازی شروع شده است."});
    if(!name)return socket.emit("room-error",{message:"نام خود را وارد کن."});
    if(r.visibility==="private"&&!checkPassword(clean(data?.password,64),r.passwordSalt,r.passwordHash)) {
      return socket.emit("room-error",{message:"رمز اتاق اشتباه است."});
    }
    if(r.players.length>=GAMES[r.game][1])return socket.emit("room-error",{message:"ظرفیت اتاق پر است."});

    const pid=rand(12);
    r.players.push({id:pid,name,connected:true,socketId:socket.id,isAI:false});
    socket.join(c);
    socket.data.room={code:c,playerId:pid};

    socket.emit("room-joined",{playerId:pid,room:publicRoom(r)});
    io.to(c).emit("system-message",name+" وارد اتاق شد.");
    publish(r);
  });

  socket.on("start-game",()=>{
    const d=findPlayer(socket);
    if(!d)return;
    if(d.p.id!==d.r.hostId)return socket.emit("room-error",{message:"فقط میزبان می‌تواند شروع کند."});
    if(d.r.status!=="waiting")return socket.emit("room-error",{message:"بازی قبلاً شروع شده است."});
    if(d.r.players.length<2)return socket.emit("room-error",{message:"حداقل دو بازیکن لازم است."});

    d.r.status="playing";
    d.r.state=initialState(d.r);

    io.to(d.r.code).emit("game-started",{
      room:publicRoom(d.r),
      state:safeStateFor(d.r,d.r.players.findIndex(p=>p.id===d.p.id))
    });

    publishState(d.r);
    if(d.r.game==="math_race")scheduleMathQuestion(d.r,1000);
    scheduleAI(d.r);
  });

  socket.on("game-action",a=>{
    const d=findPlayer(socket);
    if(!d||d.r.status!=="playing")return;
    let size;
    try{size=Buffer.byteLength(JSON.stringify(a||{}));}catch{return;}
    if(size>5000)return;

    const error=doAction(d.r,d.p,d.i,a);
    if(error)return socket.emit("room-error",{message:error});

    publishState(d.r);
    scheduleAI(d.r);
  });

  socket.on("chat-message",data=>{
    const d=findPlayer(socket);
    if(!d)return;
    const msg=clean(data?.message,240),now=Date.now();
    if(!msg||(d.p.lastChat&&now-d.p.lastChat<450))return;
    d.p.lastChat=now;
    io.to(d.r.code).emit("chat-message",{
      name:d.p.name,message:msg,time:now
    });
  });

  socket.on("leave-room",()=>leave(socket));
  socket.on("disconnect",()=>leave(socket));
});

function leave(socket) {
  const d=findPlayer(socket);
  if(!d)return;
  const {r,p}=d;
  r.players=r.players.filter(x=>x.id!==p.id);
  socket.leave(r.code);
  socket.data.room=null;

  if(!r.players.some(x=>!x.isAI)) {
    clearRoomTimers(r);
    rooms.delete(r.code);
    publishPublicRooms();
    return;
  }

  if(r.hostId===p.id) {
    const nextHost=r.players.find(x=>!x.isAI);
    if(nextHost)r.hostId=nextHost.id;
  }

  if(r.status!=="waiting") {
    clearRoomTimers(r);
    r.status="waiting";
    r.state=null;
    io.to(r.code).emit("returned-to-lobby");
  }

  io.to(r.code).emit("system-message",p.name+" خارج شد.");
  publish(r);
}

server.listen(PORT,"0.0.0.0",()=>{
  console.log("KAIRO ONLINE ARCADE");
  console.log("http://localhost:"+PORT);
});
