
"use strict";

const express = require("express");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  cors: { origin: "*" },
  pingInterval: 25000,
  pingTimeout: 20000
});

const PORT = process.env.PORT || 10000;
const MAX_PLAYERS = 8;
const rooms = new Map();

app.use(express.static(path.join(__dirname, "public")));

app.get("/api/status", (req, res) => {
  res.json({
    online: true,
    name: "KAIRO GAME",
    rooms: rooms.size,
    players: [...rooms.values()].reduce(
      (sum, room) => sum + room.players.size, 0
    )
  });
});

function makeCode() {
  let code;
  do {
    code = crypto.randomBytes(3).toString("hex").toUpperCase();
  } while (rooms.has(code));
  return code;
}

function cleanName(value) {
  return String(value || "Player")
    .replace(/[<>]/g, "")
    .trim()
    .slice(0, 18) || "Player";
}

function randomCoins() {
  return Array.from({ length: 10 }, (_, i) => ({
    id: crypto.randomUUID(),
    x: 70 + Math.random() * 760,
    y: 70 + Math.random() * 460
  }));
}

function publicRoomInfo(room) {
  return {
    code: room.code,
    name: room.name,
    players: room.players.size,
    maxPlayers: MAX_PLAYERS,
    started: room.started
  };
}

function roomList() {
  return [...rooms.values()]
    .filter(r => r.mode === "public" && !r.started)
    .map(publicRoomInfo);
}

function sendRoomList() {
  io.emit("rooms:list", roomList());
}

function playerInfo(player) {
  return {
    id: player.id,
    name: player.name,
    x: player.x,
    y: player.y,
    score: player.score,
    color: player.color
  };
}

function roomState(room) {
  return {
    code: room.code,
    name: room.name,
    mode: room.mode,
    host: room.host,
    started: room.started,
    players: [...room.players.values()].map(playerInfo),
    coins: room.coins
  };
}

function sendState(room) {
  io.to(room.code).emit("game:state", roomState(room));
}

function addPlayer(socket, room, name) {
  if (room.players.size >= MAX_PLAYERS) {
    return { error: "این اتاق پر شده است." };
  }

  if (room.started) {
    return { error: "بازی این اتاق شروع شده است." };
  }

  const player = {
    id: socket.id,
    name: cleanName(name),
    x: 120 + Math.random() * 650,
    y: 100 + Math.random() * 380,
    score: 0,
    color: [
      "#A78BFA",
      "#38BDF8",
      "#34D399",
      "#F472B6",
      "#FBBF24",
      "#FB7185",
      "#818CF8",
      "#2DD4BF"
    ][room.players.size % 8]
  };

  room.players.set(socket.id, player);
  socket.join(room.code);
  socket.data.roomCode = room.code;

  if (!room.host) room.host = socket.id;

  sendState(room);
  sendRoomList();

  return {
    success: true,
    room: roomState(room),
    playerId: socket.id
  };
}

function removePlayer(socket) {
  const code = socket.data.roomCode;
  if (!code) return;

  const room = rooms.get(code);
  if (!room) return;

  room.players.delete(socket.id);
  socket.leave(code);
  socket.data.roomCode = null;

  if (room.host === socket.id) {
    room.host = room.players.keys().next().value || null;
  }

  if (room.players.size === 0) {
    rooms.delete(code);
  } else {
    sendState(room);
  }

  sendRoomList();
}

io.on("connection", socket => {
  socket.emit("rooms:list", roomList());

  socket.on("rooms:list:request", () => {
    socket.emit("rooms:list", roomList());
  });

  socket.on("room:create", (data = {}, callback = () => {}) => {
    removePlayer(socket);

    const mode = data.mode === "private" ? "private" : "public";
    const code = makeCode();

    const room = {
      code,
      name: cleanName(data.roomName || "اتاق KAIRO"),
      mode,
      host: null,
      started: false,
      players: new Map(),
      coins: randomCoins()
    };

    rooms.set(code, room);

    const result = addPlayer(socket, room, data.playerName);

    callback(result);
  });

  socket.on("room:join", (data = {}, callback = () => {}) => {
    removePlayer(socket);

    const code = String(data.code || "").trim().toUpperCase();
    const room = rooms.get(code);

    if (!room) {
      return callback({ error: "اتاق پیدا نشد." });
    }

    callback(addPlayer(socket, room, data.playerName));
  });

  socket.on("room:quickJoin", (data = {}, callback = () => {}) => {
    removePlayer(socket);

    let room = [...rooms.values()].find(r =>
      r.mode === "public" &&
      !r.started &&
      r.players.size < MAX_PLAYERS
    );

    if (!room) {
      const code = makeCode();

      room = {
        code,
        name: "اتاق عمومی",
        mode: "public",
        host: null,
        started: false,
        players: new Map(),
        coins: randomCoins()
      };

      rooms.set(code, room);
    }

    callback(addPlayer(socket, room, data.playerName));
  });

  socket.on("game:start", callback => {
    const room = rooms.get(socket.data.roomCode);

    if (!room) {
      return callback?.({ error: "اتاق پیدا نشد." });
    }

    if (room.host !== socket.id) {
      return callback?.({ error: "فقط میزبان می‌تواند بازی را شروع کند." });
    }

    if (room.players.size < 2) {
      return callback?.({ error: "برای شروع، حداقل دو بازیکن لازم است." });
    }

    room.started = true;
    room.coins = randomCoins();

    for (const player of room.players.values()) {
      player.score = 0;
      player.x = 100 + Math.random() * 700;
      player.y = 100 + Math.random() * 400;
    }

    sendState(room);
    sendRoomList();

    callback?.({ success: true });
  });

  socket.on("player:move", (data = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || !room.started) return;

    const player = room.players.get(socket.id);
    if (!player) return;

    const x = Number(data.x);
    const y = Number(data.y);

    if (!Number.isFinite(x) || !Number.isFinite(y)) return;

    player.x = Math.max(25, Math.min(875, x));
    player.y = Math.max(25, Math.min(575, y));

    socket.to(room.code).emit("player:update", playerInfo(player));
  });

  socket.on("game:collect", (data = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || !room.started) return;

    const player = room.players.get(socket.id);
    if (!player) return;

    const coin = room.coins.find(c => c.id === data.id);
    if (!coin) return;

    const distance = Math.hypot(
      player.x - coin.x,
      player.y - coin.y
    );

    if (distance > 42) return;

    player.score += 1;

    room.coins = room.coins.filter(c => c.id !== coin.id);

    room.coins.push({
      id: crypto.randomUUID(),
      x: 50 + Math.random() * 800,
      y: 50 + Math.random() * 500
    });

    io.to(room.code).emit("game:collected", {
      playerId: player.id,
      score: player.score,
      coinId: coin.id,
      newCoin: room.coins[room.coins.length - 1]
    });
  });

  socket.on("room:leave", () => {
    removePlayer(socket);
  });

  socket.on("chat:message", (data = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;

    const player = room.players.get(socket.id);
    if (!player) return;

    const message = String(data.message || "")
      .replace(/[<>]/g, "")
      .trim()
      .slice(0, 180);

    if (!message) return;

    io.to(room.code).emit("chat:message", {
      playerId: socket.id,
      name: player.name,
      message,
      time: Date.now()
    });
  });

  socket.on("disconnect", () => {
    removePlayer(socket);
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("KAIRO GAME server running on port " + PORT);
});
