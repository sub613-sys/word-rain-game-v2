
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static("public"));

let players = {};
let words = [];
let activeWords = [];
let gameRunning = false;
let gameEndsAt = 0;
let spawnTimer = null;
let gameTimer = null;
let nextWordId = 1;
let recentWordIndices = [];
let roundSeconds = 180;

function broadcastPlayers() {
  const arr = Object.entries(players)
    .map(([id, p]) => ({ id, name: p.name, score: p.score }))
    .sort((a, b) => b.score - a.score);
  io.emit("players", arr);
  io.emit("playerCount", arr.length);
}

function sanitizeWordList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map(item => ({
      word: String(item.word || "").trim(),
      meaning: String(item.meaning || "").trim()
    }))
    .filter(item => item.word && item.meaning);
}

function getNextWord() {
  if (words.length === 0) return null;
  if (words.length === 1) return words[0];

  const recentLimit = Math.min(6, Math.max(2, Math.floor(words.length / 4)));
  let idx = Math.floor(Math.random() * words.length);
  let tries = 0;

  while (tries < 30 && recentWordIndices.includes(idx)) {
    idx = Math.floor(Math.random() * words.length);
    tries++;
  }

  recentWordIndices.push(idx);
  if (recentWordIndices.length > recentLimit) recentWordIndices.shift();

  return words[idx];
}

function makeSpawn() {
  const picked = getNextWord();
  if (!picked) return null;

  const roll = Math.random();
  let lane = "slow";
  let speed = 0.22 + Math.random() * 0.10; // slower overall
  let points = 2;

  if (roll < 0.16) {
    lane = "fast";
    speed = 0.55 + Math.random() * 0.18;
    points = 6;
  } else if (roll < 0.44) {
    lane = "medium";
    speed = 0.34 + Math.random() * 0.10;
    points = 4;
  }

  if (Math.random() < 0.07) {
    lane = "golden";
    speed = 0.78 + Math.random() * 0.14;
    points = 10;
  }

  return {
    id: nextWordId++,
    word: picked.word,
    meaning: picked.meaning,
    speed,
    points,
    lane,
    x: Math.random() * 78 + 2
  };
}

function clearTimers() {
  if (spawnTimer) clearTimeout(spawnTimer);
  if (gameTimer) clearTimeout(gameTimer);
  spawnTimer = null;
  gameTimer = null;
}

function scheduleNextSpawn() {
  if (!gameRunning) return;
  const delay = 1300 + Math.floor(Math.random() * 900);
  spawnTimer = setTimeout(() => {
    if (!gameRunning) return;
    const spawn = makeSpawn();
    if (spawn) {
      activeWords.push(spawn);
      io.emit("spawnWord", spawn);
    }
    scheduleNextSpawn();
  }, delay);
}

function startGame(seconds) {
  if (!words.length) return false;

  clearTimers();
  activeWords = [];
  recentWordIndices = [];
  gameRunning = true;
  roundSeconds = seconds;
  gameEndsAt = Date.now() + seconds * 1000;

  Object.values(players).forEach(p => {
    p.score = 0;
    p.correctStreak = 0;
  });

  io.emit("resetBoard");
  broadcastPlayers();
  io.emit("gameState", { running: true, remaining: roundSeconds });

  for (let i = 0; i < 4; i++) {
    const spawn = makeSpawn();
    if (spawn) activeWords.push(spawn);
  }

  io.emit("initialWords", activeWords);
  scheduleNextSpawn();

  gameTimer = setTimeout(() => {
    gameRunning = false;
    activeWords = [];
    io.emit("clearWords");
    io.emit("gameState", { running: false, remaining: 0 });
    broadcastPlayers();
    io.emit("gameEnd");
  }, seconds * 1000);

  return true;
}

io.on("connection", (socket) => {
  socket.on("join", (name) => {
    const cleanName = String(name || "").trim() || `학생${Math.floor(Math.random() * 900 + 100)}`;
    players[socket.id] = { name: cleanName, score: 0, correctStreak: 0 };

    socket.emit("joined", { id: socket.id, name: cleanName });
    socket.emit("wordBankCount", words.length);

    if (gameRunning) {
      socket.emit("gameState", {
        running: true,
        remaining: Math.max(0, Math.ceil((gameEndsAt - Date.now()) / 1000))
      });
      socket.emit("initialWords", activeWords);
    }

    broadcastPlayers();
  });

  socket.on("setWords", (list) => {
    const cleaned = sanitizeWordList(list);
    if (cleaned.length > 0) {
      words = cleaned;
      recentWordIndices = [];
      io.emit("wordBankCount", words.length);
      socket.emit("teacherMessage", `단어 ${words.length}개 설정 완료`);
    } else {
      socket.emit("teacherMessage", "유효한 단어가 없습니다.");
    }
  });

  socket.on("startGame", (seconds) => {
    const parsed = Math.max(30, Math.min(900, parseInt(seconds, 10) || 180));
    const ok = startGame(parsed);
    socket.emit("teacherMessage", ok ? `게임 시작! (${parsed}초)` : "단어를 먼저 설정해 주세요.");
  });

  socket.on("answer", (payload) => {
    if (!gameRunning || !players[socket.id]) return;
    const answer = String(payload?.answer || "").trim();
    if (!answer) return;

    const found = activeWords.find(w => w.meaning === answer);
    if (!found) {
      players[socket.id].correctStreak = 0;
      return;
    }

    activeWords = activeWords.filter(w => w.id !== found.id);

    let earned = found.points;
    players[socket.id].correctStreak += 1;
    if (players[socket.id].correctStreak >= 3) earned += 2;

    players[socket.id].score += earned;

    io.emit("wordSolved", {
      id: found.id,
      word: found.word,
      player: players[socket.id].name,
      points: earned,
      lane: found.lane
    });

    broadcastPlayers();
  });

  
  socket.on("stopGame", () => {
    if (!gameRunning) return;
    clearTimers();
    gameRunning = false;
    activeWords = [];
    io.emit("clearWords");
    io.emit("gameState", { running:false, remaining:0 });
    broadcastPlayers();
    io.emit("gameEnd");
  });

  socket.on("resetGame", () => {
    clearTimers();
    gameRunning = false;
    activeWords = [];
    Object.values(players).forEach(p => {
      p.score = 0;
      p.correctStreak = 0;
    });
    io.emit("clearWords");
    io.emit("gameState", { running: false, remaining: 0 });
    broadcastPlayers();
    io.emit("teacherMessage", "게임이 초기화되었습니다.");
  });

  socket.on("disconnect", () => {
    delete players[socket.id];
    broadcastPlayers();
  });
});

server.listen(3000, () => {
  console.log("Word Rain Ultimate v2 running on 3000");
});
