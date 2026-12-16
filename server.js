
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
  pingTimeout: 20000
});

const PORT = process.env.PORT || 10000;
const rooms = new Map();

const GAME_IDS = [
  "stars", "click", "memory", "colors", "puzzle",
  "words", "math", "odd", "reaction", "count",
  "order", "rps", "emoji", "maze", "team"
];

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
  return String(value || "")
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

function publicRoom(room) {
  return {
    code: room.code,
    name: room.name,
    private: room.private,
    host: room.host,
    game: room.game,
    playing: room.playing,
    players: [...room.players.values()].map(p => ({
      id: p.id,
      name: p.name,
      score: p.score,
      ready: p.ready,
      finished: p.finished,
      host: p.id === room.host
    }))
  };
}

function updateRoom(room) {
  io.to(room.code).emit("room:update", publicRoom(room));
}

function listRooms(socket) {
  socket.emit("rooms:list", [...rooms.values()]
    .filter(r => !r.private && !r.playing)
    .map(publicRoom));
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
    rooms.delete(code);
    return;
  }

  if (room.host === socket.id) {
    room.host = room.players.keys().next().value;
  }

  if (room.playing) {
    const unfinished = [...room.players.values()].some(p => !p.finished);
    if (!unfinished) finishRoom(room);
  }

  updateRoom(room);
}

function joinRoom(socket, room, name) {
  if (room.playing) {
    socket.emit("notice", "این اتاق در حال بازی است.");
    return;
  }

  if (room.players.size >= 12) {
    socket.emit("notice", "ظرفیت اتاق تکمیل است.");
    return;
  }

  leaveRoom(socket);

  const player = {
    id: socket.id,
    name: clean(name, 18) || "Player",
    score: 0,
    ready: false,
    finished: false
  };

  room.players.set(socket.id, player);
  socket.data.room = room.code;
  socket.join(room.code);

  socket.emit("room:joined", publicRoom(room));
  updateRoom(room);
}

function finishRoom(room) {
  if (!room.playing) return;

  room.playing = false;

  const ranking = [...room.players.values()]
    .sort((a, b) => b.score - a.score)
    .map(p => ({
      id: p.id,
      name: p.name,
      score: p.score
    }));

  io.to(room.code).emit("game:finished", { ranking });
  updateRoom(room);
}

io.on("connection", socket => {
  socket.data.room = null;
  socket.emit("connected", { id: socket.id });

  socket.on("rooms:list", () => listRooms(socket));

  socket.on("room:create", data => {
    const room = {
      code: makeCode(),
      name: clean(data?.roomName, 24) || "اتاق جدید",
      private: !!data?.private,
      host: socket.id,
      game: null,
      playing: false,
      players: new Map()
    };

    rooms.set(room.code, room);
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
    let room = [...rooms.values()].find(r =>
      !r.private && !r.playing && r.players.size < 12
    );

    if (!room) {
      room = {
        code: makeCode(),
        name: "اتاق عمومی",
        private: false,
        host: socket.id,
        game: null,
        playing: false,
        players: new Map()
      };
      rooms.set(room.code, room);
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
      socket.emit("notice", "فقط میزبان اتاق می‌تواند بازی را شروع کند.");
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

    for (const player of room.players.values()) {
      player.score = 0;
      player.finished = false;
      player.ready = false;
    }

    io.to(room.code).emit("game:started", {
      game: gameId,
      room: publicRoom(room),
      duration: 30
    });

    updateRoom(room);
  });

  socket.on("game:score", amount => {
    const room = rooms.get(socket.data.room);
    if (!room || !room.playing) return;

    const player = room.players.get(socket.id);
    if (!player || player.finished) return;

    const points = Math.floor(Number(amount));
    if (!Number.isFinite(points) || points < 1 || points > 10) return;

    player.score = Math.min(9999, player.score + points);

    io.to(room.code).emit("score:update", {
      id: socket.id,
      score: player.score,
      players: [...room.players.values()].map(p => ({
        id: p.id,
        name: p.name,
        score: p.score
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
      id: socket.id,
      name: player.name
    });

    const allFinished = [...room.players.values()].every(p => p.finished);
    if (allFinished) finishRoom(room);
    else updateRoom(room);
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
