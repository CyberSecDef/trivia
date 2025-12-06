/* eslint-disable no-console */
const path = require("path");
const http = require("http");
const express = require("express");
const compression = require("compression");
const { WebSocketServer } = require("ws");
const { v4: uuidv4 } = require("uuid");

const HOST = "0.0.0.0";
const PORT = 8005;
const ROUND_MS = 20_000;
const INTERMISSION_MS = 20_000;
const MAX_NAME_LEN = 16;
const DISCONNECT_GRACE_MS = 10_000;

const fs = require("fs");
const QUESTION_FILE = process.env.QUESTION_FILE || path.join(__dirname, "data", "questions.json");


const CATEGORIES = [
  { key: "Geography", color: "#3b82f6" },
  { key: "Entertainment", color: "#a855f7" },
  { key: "History", color: "#ef4444" },
  { key: "Arts/Literature", color: "#f59e0b" },
  { key: "Science/Nature", color: "#10b981" },
  { key: "Sports/Leisure", color: "#eab308" }
];

let QUESTION_BANK = [];   // filled by loadQuestions()
let shuffledQuestions = [];
let qIndex = 0;

const isValidItem = (q) =>
  q &&
  typeof q.category === "string" &&
  typeof q.question === "string" &&
  typeof q.answer === "string" &&
  Array.isArray(q.choices) &&
  q.choices.length === 3 &&
  q.choices.every(c => typeof c === "string");

const loadQuestions = () => {
  try {
    const raw = fs.readFileSync(QUESTION_FILE, "utf8");
    const data = JSON.parse(raw);
    const list = Array.isArray(data) ? data.filter(isValidItem) : [];
    if (!list.length) throw new Error("No valid questions found");

    QUESTION_BANK = list;
    resetQuestionOrder();      // re-shuffle for current/next game
    console.log(`Loaded ${QUESTION_BANK.length} questions from ${QUESTION_FILE}`);
    logEvent(`📚 Loaded ${QUESTION_BANK.length} questions`);
  } catch (err) {
    console.error("Failed to load questions:", err.message);
    if (!QUESTION_BANK.length) {
      // Fallback: tiny built-in set so the server still runs
      QUESTION_BANK = [
        { category:"Geography", question:"What is the capital of Iceland?", answer:"Reykjavík", choices:["Akureyri","Oslo","Tórshavn"] },
        { category:"Science/Nature", question:"Particle that gives mass?", answer:"Higgs boson", choices:["Gluon","Muon","Neutrino"] }
      ];
      resetQuestionOrder();
      logEvent("⚠️ Using fallback questions (couldn’t load file)");
    }
  }
};

const shuffle = (array) => {
  const a = array.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = (Math.random() * (i + 1)) | 0;
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

const resetQuestionOrder = () => {
  shuffledQuestions = shuffle(QUESTION_BANK);
  qIndex = 0;
};



const app = express();
app.use(compression());
app.use(express.static(path.join(__dirname, "public"), { maxAge: "1h" }));

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// ----- State -----
const players = new Map();
let roundNumber = 0;
let questionStart = 0;
let intermission = false;
let currentQ = null;
let roundTimer = null;

const eventLog = [];
const logEvent = (text) => {
  const evt = { t: Date.now(), text };
  eventLog.push(evt);
  if (eventLog.length > 200) eventLog.shift();
  broadcast({ type: "event_log", payload: evt });
};

const broadcast = (obj) => {
  const msg = JSON.stringify(obj);
  wss.clients.forEach((ws) => {
    if (ws.readyState === ws.OPEN) ws.send(msg);
  });
};

const sanitizePlayer = (p) => !p ? null : ({
  id: p.id,
  name: p.name,
  tokens: p.tokens,
  totalTokensEarned: p.totalTokensEarned,
  lockedUntilNext: p.lockedUntilNext ?? false
});

const getLeaderboard = () => {
  const now = Date.now();
  return Array.from(players.values())
    // Only show connected players or very-recent disconnects (grace window)
    .filter(p => p.connected || (now - p.lastSeen) < DISCONNECT_GRACE_MS)
    .sort((a, b) =>
      b.totalTokensEarned - a.totalTokensEarned || a.name.localeCompare(b.name)
    )
    .slice(0, 10)
    .map(p => ({ name: p.name, totalTokensEarned: p.totalTokensEarned }));
};


const snapshotPayload = (sessionId) => {
  const me = players.get(sessionId) || null;
  const leader = getLeaderboard();
  const timeLeft = currentQ ? Math.max(0, ROUND_MS - (Date.now() - questionStart)) : 0;
  return {
    type: "snapshot",
    payload: {
      you: sanitizePlayer(me),
      roundNumber,
      intermission,
      currentQ: currentQ ? {
        id: currentQ.id,
        category: currentQ.category,
        question: currentQ.question,
        answers: currentQ.answers,
        timeLeft
      } : null,
      categories: CATEGORIES,
      leaderboard: leader,
      eventLog
    }
  };
};

const initTokens = () => {
  const t = {};
  for (const c of CATEGORIES) t[c.key] = { count: 0, earned: false };
  return t;
};

const initPlayer = (sessionId, name = "Player") => {
  const safeName = (name || "Player").toString().slice(0, MAX_NAME_LEN);
  const p = {
    id: sessionId,
    name: safeName,
    tokens: initTokens(),
    totalTokensEarned: 0,
    connected: true,
    lastSeen: Date.now(),
    hasAnsweredThisRound: false,
    lockedUntilNext: false
  };
  players.set(sessionId, p);
  logEvent(`🟢 ${safeName} joined the game`);
  return p;
};

const ensurePlayer = (sessionId, name) => {
  let p = players.get(sessionId);
  if (!p) p = initPlayer(sessionId, name);
  else {
    if (name && name !== p.name) p.name = name.slice(0, MAX_NAME_LEN);
    p.connected = true;
    p.lastSeen = Date.now();
  }
  return p;
};

const resetRoundFlags = () => {
  for (const p of players.values()) {
    p.hasAnsweredThisRound = false;
    p.lockedUntilNext = false;
  }
};

const catKeys = new Set(CATEGORIES.map((c) => c.key));
const isValidCategory = (key) => catKeys.has(key);

const sendToPlayer = (sessionId, obj) => {
  const msg = JSON.stringify(obj);
  wss.clients.forEach((ws) => {
    if (ws.readyState === ws.OPEN && ws._sessionId === sessionId) ws.send(msg);
  });
};

const scheduleNextTick = () => {
  if (roundTimer) clearTimeout(roundTimer);
  roundTimer = setTimeout(() => {
    broadcast({ type: "round_end", payload: { id: currentQ.id, roundNumber } });
    nextQuestion();
  }, ROUND_MS);
};



const nextQuestion = () => {
  intermission = false;
  //const raw = QUESTION_BANK[qIndex % QUESTION_BANK.length];
  //qIndex++;
  // Ensure we have a shuffled order ready
  if (!shuffledQuestions.length || qIndex >= shuffledQuestions.length) {
    resetQuestionOrder();
  }
  const raw = shuffledQuestions[qIndex++];

  const options = shuffle([raw.answer, ...raw.choices]);
  const correctIndex = options.indexOf(raw.answer);
  currentQ = {
    id: uuidv4(),
    category: raw.category,
    question: raw.question,
    answers: options,
    correctIndex
  };
  roundNumber++;
  if(roundNumber > 100){roundNumber = 1}
  questionStart = Date.now();
  resetRoundFlags();
  broadcast({
    type: "question",
    payload: {
      id: currentQ.id,
      category: currentQ.category,
      question: currentQ.question,
      answers: currentQ.answers,
      roundNumber,
      durationMs: ROUND_MS
    }
  });
  logEvent(`❓ New Question (${currentQ.category}) — Round ${roundNumber}`);
  scheduleNextTick();
};

loadQuestions();

const startGameLoop = () => {
  if (roundTimer) clearTimeout(roundTimer);
  logEvent("▶️ Game started");
  nextQuestion();
};

const awardProgress = (player, categoryKey) => {
  const tok = player.tokens[categoryKey];
  if (!tok || tok.earned) return;

  // Increment and clamp
  tok.count = Math.min(5, tok.count + 1);

  // Did this action earn the token?
  const justEarned = tok.count >= 5 && !tok.earned;
  if (justEarned) {
    tok.earned = true;
    player.totalTokensEarned += 1;

    // Immediately reflect the earned token to the player BEFORE announcing anything else
    sendToPlayer(player.id, { type: "you_update", payload: sanitizePlayer(player) });

    logEvent(`🏅 ${player.name} earned the ${categoryKey} token`);
    broadcast({ type: "token_earned", payload: { name: player.name, category: categoryKey }});
    broadcast({ type: "leaderboard", payload: getLeaderboard() });
  } else {
    // Still reflect the new per-category count locally
    sendToPlayer(player.id, { type: "you_update", payload: sanitizePlayer(player) });
  }

  // Win check AFTER the player's UI has been updated
  const allEarned = CATEGORIES.every(c => player.tokens[c.key]?.earned);

  if (allEarned) {
    // Tiny next-tick delay to guarantee the client paints the final token state first
    setTimeout(() => {
      logEvent(`👑 ${player.name} won the game!`);
      broadcast({ type: "winner", payload: { name: player.name }});
      startIntermission(player.name);
    }, 50);
  }
};


// ===== Intermission with FULL RESET (per-game + leaderboard) =====
const startIntermission = (winnerName) => {
  intermission = true;
  roundNumber = 1;
  if (roundTimer) clearTimeout(roundTimer);
  broadcast({ type: "intermission", payload: { ms: INTERMISSION_MS, winnerName } });

  setTimeout(() => {
    // Reset per-player tokens AND leaderboard metric
    for (const p of players.values()) {
      p.tokens = initTokens();
      p.hasAnsweredThisRound = false;
      p.lockedUntilNext = false;
      p.totalTokensEarned = 0; // <-- Reset leaderboard for new game/season
    }
    // Re-shuffle the question order for the new game
    resetQuestionOrder();

    logEvent("🔄 New game starting");
    broadcast({ type: "leaderboard", payload: getLeaderboard() });
    startGameLoop();
  }, INTERMISSION_MS);

};

// ----- WebSocket wiring -----
wss.on("connection", (ws) => {
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });

  ws.on("message", (buf) => {
    let data;
    try { data = JSON.parse(buf.toString()); } catch { return; }
    const { type, payload } = data || {};

    if (type === "hello") {
      let { sessionId, name } = payload || {};
      if (!sessionId) sessionId = uuidv4();
      const player = ensurePlayer(sessionId, name);
      ws._sessionId = sessionId;
      ws.send(JSON.stringify({ type: "hello_ack", payload: { sessionId } }));
      ws.send(JSON.stringify(snapshotPayload(sessionId)));
      broadcast({ type: "leaderboard", payload: getLeaderboard() });
      return;
    }

    if (!ws._sessionId) return;
    const me = players.get(ws._sessionId);
    if (!me) return;

    if (type === "set_name") {
      const nm = (payload?.name || "").toString().slice(0, MAX_NAME_LEN) || "Player";
      me.name = nm;
      logEvent(`✏️ ${nm} updated their name`);
      broadcast({ type: "leaderboard", payload: getLeaderboard() });
      sendToPlayer(me.id, { type: "you_update", payload: sanitizePlayer(me) });
      return;
    }

    if (type === "answer") {
      if (!currentQ || intermission) return;
      if (payload?.qid !== currentQ.id) {
        sendToPlayer(me.id, { type: "stale_round", payload: { roundNumber } });
        return;
      }
      if (me.lockedUntilNext || me.hasAnsweredThisRound) return;

      me.hasAnsweredThisRound = true;
      const correct = Number(payload?.answerIndex) === currentQ.correctIndex;

      if (correct) {
        if (isValidCategory(currentQ.category)) awardProgress(me, currentQ.category);
        sendToPlayer(me.id, { type: "answer_result", payload: { correct: true } });
      } else {
        me.lockedUntilNext = true;
        sendToPlayer(me.id, { type: "answer_result", payload: { correct: false } });
      }
    }
  });

  ws.on("close", () => {
    const id = ws._sessionId;
    if (id && players.has(id)) {
      const p = players.get(id);
      p.connected = false;
      p.lastSeen = Date.now();
      logEvent(`🔴 ${p.name} disconnected`);
      broadcast({ type: "leaderboard", payload: getLeaderboard() });
    }
  });
});

// Keep-alive
const HEARTBEAT_MS = 30_000;
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  });
}, HEARTBEAT_MS);

const PRUNE_IDLE_MS = 30 * 60 * 1000; // 30 minutes
setInterval(() => {
  const now = Date.now();
  for (const [id, p] of players.entries()) {
    if (!p.connected && (now - p.lastSeen) > PRUNE_IDLE_MS) {
      players.delete(id);
      // No event-log spam here; they were already marked disconnected earlier.
    }
  }
  // Refresh leaderboard in case pruning changed the top-10
  broadcast({ type: "leaderboard", payload: getLeaderboard() });
}, 60 * 1000);


// Boot
server.listen(PORT, () => {
  console.log(`Trivia server listening on http://${HOST}:${PORT}`);
  startGameLoop();
});
