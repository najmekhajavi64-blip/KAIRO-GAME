"use strict";

const express = require("express");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  pingInterval: 25000,
  pingTimeout: 20000,
  maxHttpBufferSize: 1e6
});

const PORT = process.env.PORT || 10000;
const rooms = new Map();

const GAME_IDS = [
  "stars", "click", "memory", "colors", "puzzle",
  "words", "math", "odd", "reaction", "count",
  "order", "rps", "emoji", "maze", "team"
];

const GAME_DURATION = 30;
const MAX_PLAYERS = 12;

app.use(express.static(path.join(__dirname, "public")));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.get("/api/status", (req, res) => {
  res.json({
    online: true,
    name: "KAIRO GAME",
    players: io.engine.clientsCount,
    rooms: rooms.size
  });
});

function clean(value, max = 24) {
  return String(value ?? "")
    .replace(/[<>]/g, "")
    .trim()
    .slice(0, max);
}

function makeCode() {
  let code;
  do {
    code = crypto.randomBytes(3).toString("hex").toUpperCase();
  } while (rooms.has(code));
  return code;
}

function createRoom(socket, data = {}) {
  const room = {
    code: makeCode(),
    name: clean(data.roomName, 24) || "اتاق جدید",
    private: !!data.private,
    host: socket.id,
    game: null,
    playing: false,
    gameTimer: null,
    gameStartedAt: null,
    players: new Map()
  };

  rooms.set(room.code, room);
  return room;
}

function roomInfo(room) {
  return {
    code: room.code,
    name: room.name,
    private: room.private,
    host: room.host,
    game: room.game,
    playing: room.playing,
    players: [...room.players.values()].map(player => ({
      id: player.id,
      name: player.name,
      score: player.score,
      ready: player.ready,
      finished: player.finished,
      host: player.id === room.host
    }))
  };
}

function updateRoom(room) {
  io.to(room.code).emit("room:update", roomInfo(room));
}

function listRooms(socket) {
  socket.emit(
    "rooms:list",
    [...rooms.values()]
      .filter(room => !room.private && !room.playing)
      .map(roomInfo)
  );
}

function stopRoomTimer(room) {
  if (room.gameTimer) {
    clearTimeout(room.gameTimer);
    room.gameTimer = null;
  }
}

function finishRoom(room, reason = "completed") {
  if (!room || !room.playing) return;

  stopRoomTimer(room);
  room.playing = false;

  const ranking = [...room.players.values()]
    .sort((a, b) => b.score - a.score)
    .map(player => ({
      id: player.id,
      name: player.name,
      score: player.score
    }));

  io.to(room.code).emit("game:finished", {
    ranking,
    reason
  });

  updateRoom(room);
}

function deleteRoom(room) {
  if (!room) return;
  stopRoomTimer(room);
  rooms.delete(room.code);
}

function leaveRoom(socket) {
  const code = socket.data.room;
  if (!code) return;

  const room = rooms.get(code);

  socket.leave(code);
  socket.data.room = null;

  if (!room) return;

  room.players.delete(socket.id);

  if (room.players.size === 0) {
    deleteRoom(room);
    return;
  }

  if (room.host === socket.id) {
    room.host = room.players.keys().next().value;
  }

  if (room.playing) {
    const allFinished = [...room.players.values()]
      .every(player => player.finished);

    if (allFinished) {
      finishRoom(room, "completed");
      return;
    }
  }

  updateRoom(room);
}

function joinRoom(socket, room, name) {
  if (room.playing) {
    socket.emit("notice", "این اتاق در حال بازی است.");
    return;
  }

  if (room.players.size >= MAX_PLAYERS) {
    socket.emit("notice", "ظرفیت اتاق تکمیل است.");
    return;
  }

  if (socket.data.room === room.code) {
    socket.emit("room:joined", roomInfo(room));
    return;
  }

  leaveRoom(socket);

  const playerName = clean(name, 18) || "Player";

  room.players.set(socket.id, {
    id: socket.id,
    name: playerName,
    score: 0,
    ready: false,
    finished: false,
    lastScoreAt: 0
  });

  socket.data.room = room.code;
  socket.join(room.code);

  socket.emit("room:joined", roomInfo(room));
  updateRoom(room);
}

io.on("connection", socket => {
  socket.data.room = null;

  socket.on("rooms:list", () => {
    listRooms(socket);
  });

  socket.on("room:create", data => {
    if (socket.data.room) leaveRoom(socket);

    const room = createRoom(socket, data);
    joinRoom(socket, room, data?.name);
    listRooms(socket);
  });

  socket.on("room:join", data => {
    const code = clean(data?.code, 6).toUpperCase();
    const room = rooms.get(code);

    if (!room) {
      socket.emit("notice", "اتاق پیدا نشد.");
      return;
    }

    joinRoom(socket, room, data?.name);
  });

  socket.on("room:quick", data => {
    let room = [...rooms.values()].find(item =>
      !item.private &&
      !item.playing &&
      item.players.size < MAX_PLAYERS
    );

    if (!room) {
      room = createRoom(socket, {
        roomName: "اتاق عمومی",
        private: false
      });
    }

    joinRoom(socket, room, data?.name);
  });

  socket.on("room:leave", () => {
    leaveRoom(socket);
    listRooms(socket);
  });

  socket.on("player:ready", value => {
    const room = rooms.get(socket.data.room);
    if (!room || room.playing) return;

    const player = room.players.get(socket.id);
    if (!player) return;

    player.ready = !!value;
    updateRoom(room);
  });

  socket.on("game:start", gameId => {
    const room = rooms.get(socket.data.room);

    if (!room || room.host !== socket.id) {
      socket.emit("notice", "فقط میزبان می‌تواند بازی را شروع کند.");
      return;
    }

    if (room.playing) {
      socket.emit("notice", "بازی در حال اجراست.");
      return;
    }

    if (!GAME_IDS.includes(gameId)) {
      socket.emit("notice", "بازی انتخاب‌شده معتبر نیست.");
      return;
    }

    if (room.players.size < 1) {
      socket.emit("notice", "ابتدا وارد اتاق شو.");
      return;
    }

    room.game = gameId;
    room.playing = true;
    room.gameStartedAt = Date.now();

    for (const player of room.players.values()) {
      player.score = 0;
      player.finished = false;
      player.ready = false;
      player.lastScoreAt = 0;
    }

    io.to(room.code).emit("game:started", {
      game: gameId,
      room: roomInfo(room),
      duration: GAME_DURATION,
      startedAt: room.gameStartedAt
    });

    // پایان بازی توسط سرور؛ حتی اگر یک بازیکن ارتباطش قطع شود.
    room.gameTimer = setTimeout(() => {
      finishRoom(room, "time");
    }, GAME_DURATION * 1000);
  });

  socket.on("game:score", amount => {
    const room = rooms.get(socket.data.room);
    if (!room || !room.playing) return;

    const player = room.players.get(socket.id);
    if (!player || player.finished) return;

    const now = Date.now();

    // محدودیت ارسال امتیاز برای کاهش تقلب و اسپم.
    if (now - player.lastScoreAt < 180) return;

    const points = Math.floor(Number(amount));

    if (!Number.isFinite(points) || points < 1 || points > 10) {
      return;
    }

    player.lastScoreAt = now;
    player.score = Math.min(9999, player.score + points);

    io.to(room.code).emit("score:update", {
      id: socket.id,
      score: player.score,
      players: [...room.players.values()].map(item => ({
        id: item.id,
        name: item.name,
        score: item.score
      }))
    });
  });

  socket.on("game:finish", () => {
    const room = rooms.get(socket.data.room);
    if (!room || !room.playing) return;

    const player = room.players.get(socket.id);
    if (!player || player.finished) return;

    player.finished = true;

    io.to(room.code).emit("game:player-finished", {
      id: player.id,
      name: player.name
    });

    const allFinished = [...room.players.values()]
      .every(item => item.finished);

    if (allFinished) {
      finishRoom(room, "completed");
    }
  });

  socket.on("chat:send", message => {
    const room = rooms.get(socket.data.room);
    if (!room) return;

    const player = room.players.get(socket.id);
    if (!player) return;

    const text = clean(message, 250);
    if (!text) return;

    io.to(room.code).emit("chat:message", {
      name: player.name,
      text,
      time: Date.now()
    });
  });

  socket.on("disconnect", () => {
    leaveRoom(socket);
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("KAIRO GAME running on port " + PORT);
});
