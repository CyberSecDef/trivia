(() => {
  const WS_PATH = (location.protocol === "https:" ? "wss://" : "ws://") + location.host;
  const NAME_KEY = "trivia_name";
  const SID_KEY = "trivia_session_id";
  const LAST_ROUND_KEY = "trivia_last_round";
  const LAST_QID_KEY = "trivia_last_qid";
  const DISC_AT_KEY = "trivia_disc_at";
  const ALLOW_TRUSTED_HTML = true; 


  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => document.querySelectorAll(sel);

  const connDot = $("#conn-dot");
  const connText = $("#conn-text");
  const nameForm = $("#name-form");
  const nameInput = $("#name-input");
  const roundLabel = $("#round-label");
  const timerEl = $("#timer");
  const tokensEl = $("#tokens");
  const qArea = $("#question-area");
  const catPill = $("#category-pill");
  const qText = $("#question-text");
  const answersEl = $("#answers");
  const leaderboardEl = $("#leaderboard");
  const eventLogEl = $("#event-log");
  const winnerModal = $("#winner-modal");
  const winnerTitle = $("#winner-title");
  const modalClose = $("#modal-close");
  const confettiCanvas = $("#confetti");

  let ws;
  let reconnectTimer = null;
  let refreshKill = null;
  let heartbeat;
  let sessionId = localStorage.getItem(SID_KEY) || null;
  let myName = localStorage.getItem(NAME_KEY) || "";
  let fadeTimeout = null;
  let fadingForId = null;
  let answerButtons = [];
  let selectedAnswerIdx = null;



  if (!sessionId) { sessionId = randUUID(); localStorage.setItem(SID_KEY, sessionId); }
  if (myName) nameInput.value = myName;

  // Local UI/session state
  let categories = [];
  let you = null;
  let currentQ = null; // {id, category, question, answers, timeLeft?}
  let roundNumber = 0;
  let intermission = false;
  let answeredThisRound = false;

// Decode &nbsp; &lt; etc. without rendering tags
const decodeEntities = (s) => {
  const el = document.createElement("textarea");
  el.innerHTML = s;
  return el.value;
};

// Decode double-escaped unicode like "\\u0031" -> "1"
const decodeUnicodeEscapes = (s) =>
  s.replace(/\\u([0-9a-fA-F]{4})/g, (_, g1) =>
    String.fromCharCode(parseInt(g1, 16))
  );

// Normalize any inbound text: unicode + HTML entities
const normalizeText = (s) => decodeEntities(decodeUnicodeEscapes(String(s)));


  function randUUID(){
      return "uuid-" + Math.random().toString(36).substring(2) + Date.now().toString(36)
  }
  // --- Connect / Reconnect ---
  function connect() {
    ws = new WebSocket(WS_PATH);
    setConn(false);

    ws.addEventListener("open", () => {
      setConn(true);
      ws.send(JSON.stringify({ type: "hello", payload: { sessionId, name: myName || "Player" }}));
      // Cancel any auto-refresh countdown if it existed
      localStorage.removeItem(DISC_AT_KEY);
      if (refreshKill) { clearTimeout(refreshKill); refreshKill = null; }
    });

    ws.addEventListener("message", onMessage);
    ws.addEventListener("close", onClose);
    ws.addEventListener("error", onClose);
  }

  function onClose() {
    setConn(false);
    // Record disconnect timestamp; if >10s, hard refresh to resync
    localStorage.setItem(DISC_AT_KEY, String(Date.now()));
    if (!refreshKill) {
      refreshKill = setInterval(() => {
        const t = Number(localStorage.getItem(DISC_AT_KEY) || "0");
        if (t && Date.now() - t > 10_000) {
          location.reload();
        }
      }, 1000);
    }
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, 1000 + Math.random()*1500);
  }

  function setConn(ok) {
    if (ok) {
      connDot.classList.remove("dot-red");
      connDot.classList.add("dot-green");
      connText.textContent = "Connected";
    } else {
      connDot.classList.remove("dot-green");
      connDot.classList.add("dot-red");
      connText.textContent = "Disconnected";
    }
  }

  // --- Messages ---
  function onMessage(evt) {
    const msg = JSON.parse(evt.data);
    switch (msg.type) {
      case "hello_ack":
        // noop
        break;
      case "snapshot":
        applySnapshot(msg.payload);
        break;
      case "question":
        applyQuestion(msg.payload);
        break;
      case "round_end":
        // Only fade if this round_end matches the question we're currently showing.
        if (currentQ && msg.payload && msg.payload.id === currentQ.id) {
          fadeOutQA(currentQ.id);
        }

        break;
      case "answer_result":
        markAnswerResult(msg.payload.correct);
        break;
      case "you_update":
        you = msg.payload;
        renderTokens();
        break;
      case "leaderboard":
        renderLeaderboard(msg.payload);
        break;
      case "event_log":
        addEvent(msg.payload);
        break;
      case "token_earned":
        addEvent({ t: Date.now(), text: `🏅 ${msg.payload.name} earned ${msg.payload.category}` });
        break;
      case "winner":
        onWinner(msg.payload.name);
        break;
      case "intermission":
        intermission = true;
        roundLabel.textContent = `Intermission — ${Math.round(msg.payload.ms/1000)}s`;
        break;
      case "stale_round":
        // Clear local selection and wait for the incoming snapshot/question
        answeredThisRound = false;
        localStorage.removeItem(LAST_QID_KEY);
        break;
    }
  }

  function applySnapshot(s) {
    you = s.you;
    categories = s.categories || [];
    roundNumber = s.roundNumber;
    intermission = s.intermission;
    renderEventLog(s.eventLog || []);
    renderLeaderboard(s.leaderboard || []);
    renderTokens();
    if (s.currentQ) {
      // Respect server timeLeft
      applyQuestion(s.currentQ);
    } else {
      clearQA();
    }
  }

  function applyQuestion(q) {
    // Cancel any pending fade from the previous question
    if (fadeTimeout) { clearTimeout(fadeTimeout); fadeTimeout = null; }
    fadingForId = null;
    
    intermission = false;
    currentQ = q;
    roundNumber = roundNumber || 0;
    roundLabel.textContent = `Round ${q.roundNumber ?? roundNumber}`;
    catPill.textContent = q.category;
    catPill.style.borderColor = categoryColor(q.category) || "#ffffff50";
    const qStr = normalizeText(q.question);
    if (ALLOW_TRUSTED_HTML) qText.innerHTML = qStr;
    else qText.textContent = qStr;
    
    answersEl.innerHTML = "";
    
    answerButtons = [];
    selectedAnswerIdx = null;
    q.answers.forEach((ans, idx) => {
      const btn = document.createElement("button");
      btn.className = "answer";
      const aStr = normalizeText(ans);
      if (ALLOW_TRUSTED_HTML) btn.innerHTML = aStr;
      else btn.textContent = aStr;
      btn.dataset.idx = idx;
      btn.addEventListener("click", () => {
        selectedAnswerIdx = idx;
        sendAnswer(q.id, idx);
      });
      answersEl.appendChild(btn);
      answerButtons.push(btn);
    });

    qArea.style.opacity = 1;
    answeredThisRound = false;
    localStorage.setItem(LAST_ROUND_KEY, String(q.roundNumber ?? roundNumber));
    localStorage.setItem(LAST_QID_KEY, q.id);

    startTimer(q.timeLeft ?? 20_000);
  }

  function fadeOutQA(qid) {
    // If we’re already fading a different question, cancel that fade
    if (fadeTimeout && fadingForId && fadingForId !== qid) {
      clearTimeout(fadeTimeout);
      fadeTimeout = null;
      fadingForId = null;
    }
    fadingForId = qid;
    qArea.style.opacity = 0.25;
    fadeTimeout = setTimeout(() => {
      // Only clear if we’re still fading the same question
      if (fadingForId === qid) {
        clearQA();
        fadingForId = null;
        fadeTimeout = null;
      }
    }, 400);
  }

  function clearQA() {
    qText.textContent = "Waiting for question…";
    answersEl.innerHTML = "";
    catPill.textContent = "";
    catPill.style.borderColor = "#ffffff20";
    stopTimer();
  }

  
  function markAnswerResult(correct) {
    answerButtons.forEach(b => b.classList.add("disabled"));
    if (selectedAnswerIdx !== null && answerButtons[selectedAnswerIdx]) {
      answerButtons[selectedAnswerIdx].classList.add(correct ? "correct" : "wrong");
    }
    answeredThisRound = true;
  }


  function sendAnswer(qid, answerIndex) {
    if (!ws || ws.readyState !== ws.OPEN) return;
    if (answeredThisRound) return;
    const staleQ = localStorage.getItem(LAST_QID_KEY);
    if (staleQ && staleQ !== qid) {
      // stale; wait for new snapshot from server
      return;
    }
    ws.send(JSON.stringify({ type: "answer", payload: { qid, answerIndex } }));
  }

  // --- Tokens / Leaderboard / Events ---
  function categoryColor(cat) {
    const c = categories.find(x => x.key === cat || x.key === (cat || ""));
    return c ? c.color : "#ffffff66";
  }

  function renderTokens() {
    tokensEl.innerHTML = "";
    const tok = (you && you.tokens) ? you.tokens : {};
    categories.forEach(cat => {
      const t = tok[cat.key] || { count: 0, earned: false };
      const btn = document.createElement("div");
      btn.className = "token";
      btn.style.color = cat.color;
      if (t.earned) { 
          btn.classList.add("earned"); 
          btn.style.background = cat.color; 
           }


      btn.innerHTML = `<div>${t.count} / 5</div><small>${cat.key}</small>`;
      tokensEl.appendChild(btn);
    });
  }

  function renderLeaderboard(list) {
    leaderboardEl.innerHTML = "";
    list.forEach((row, idx) => {
      const li = document.createElement("li");
      li.innerHTML = `<span>${idx+1}. ${escapeHtml(row.name)}</span><span>${row.totalTokensEarned}</span>`;
      leaderboardEl.appendChild(li);
    });
  }

  function addEvent(evt) {
    const li = document.createElement("li");
    const d = new Date(evt.t);
    const hh = String(d.getHours()).padStart(2,"0");
    const mm = String(d.getMinutes()).padStart(2,"0");
    const ss = String(d.getSeconds()).padStart(2,"0");
    li.textContent = `[${hh}:${mm}:${ss}] ${evt.text}`;
    eventLogEl.appendChild(li);
    eventLogEl.scrollTop = eventLogEl.scrollHeight;
  }
  function renderEventLog(list) {
    eventLogEl.innerHTML = "";
    list.forEach(addEvent);
  }

  // --- Timer ---
  let timerInt = null;
  let timerEndAt = 0;
  function startTimer(ms) {
    stopTimer();
    timerEndAt = Date.now() + (ms || 20_000);
    tickTimer();
    timerInt = setInterval(tickTimer, 100);
  }
  function stopTimer() {
    if (timerInt) clearInterval(timerInt);
    timerInt = null;
    timerEl.textContent = "";
  }
  function tickTimer() {
    const rem = Math.max(0, timerEndAt - Date.now());
    timerEl.textContent = `${(rem/1000).toFixed(1)}s`;
  }

  // --- Winner / Confetti ---
  function onWinner(name) {
    winnerTitle.textContent = (you && name === you.name) ? "You won! 🎉" : `${name} won!`;
    winnerModal.classList.remove("hidden");
    runConfetti(2500);
  }
  modalClose.addEventListener("click", () => winnerModal.classList.add("hidden"));

  function runConfetti(ms=2000) {
    const ctx = confettiCanvas.getContext("2d");
    const W = confettiCanvas.width = innerWidth;
    const H = confettiCanvas.height = innerHeight;
    const pieces = Array.from({length: 180}, () => ({
      x: Math.random()*W, y: -20 - Math.random()*H,
      vx: (Math.random()-0.5)*2, vy: 2+Math.random()*3,
      r: 2+Math.random()*4
    }));
    let stopAt = Date.now() + ms;
    function frame() {
      ctx.clearRect(0,0,W,H);
      for (const p of pieces) {
        p.x += p.vx; p.y += p.vy; p.vy *= 0.995;
        if (p.y > H) { p.y = -10; p.x = Math.random()*W; }
        ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, Math.PI*2);
        ctx.fillStyle = ["#3b82f6","#a855f7","#ef4444","#f59e0b","#10b981","#eab308"][p.r|0 % 6];
        ctx.fill();
      }
      if (Date.now() < stopAt && !winnerModal.classList.contains("hidden")) requestAnimationFrame(frame);
      else ctx.clearRect(0,0,W,H);
    }
    frame();
  }

  // --- Forms ---
  nameForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const nm = nameInput.value.trim().slice(0,16) || "Player";
    myName = nm;
    localStorage.setItem(NAME_KEY, myName);
    if (ws && ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: "set_name", payload: { name: myName }}));
    }
  });

  // --- Utilities ---
  function escapeHtml(s){return (s||"").replace(/[&<>"']/g, m=>({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#039;" }[m]))}

  // Kick off
  connect();
})();
