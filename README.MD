# Web Trivia Arena

Massively-multiplayer web trivia using **Express** + **native WebSockets**, with reconnect-resume, six category tokens, 20s rounds, event log, confetti wins, and a Top-10 leaderboard.

## Quick Start

```bash
npm install
npm start
Then open: http://localhost:8005

Features
6 category tokens (earn each by 5 correct answers)

20-second rounds; wrong answers lock until next round

Winner modal and confetti; 20-second intermission between games

Top-10 leaderboard (cumulative tokens earned)

Event log: joins/leaves/token wins/winner/round starts

Reconnect-resume with localStorage session; auto-refresh if disconnected > 10s

Stateless static frontend in /public, single Node process, zero DB

File Layout
pgsql
Copy code
trivia-game/
├── package.json
├── server.js
├── /public
│   ├── index.html
│   ├── styles.css
│   └── client.js
└── README.md
Extending
Add questions: Edit QUESTION_BANK in server.js. Keep category as one of:
Geography, Entertainment, History, Arts/Literature, Science/Nature, Sports/Leisure.

Colors: Tweak CATEGORIES in server.js or CSS token styles in styles.css.

PM2: pm2 start server.js --name trivia --env production

Behind a reverse proxy: terminate TLS at proxy and forward to localhost:8005.

Notes
Server is source-of-truth for scores/tokens; client mirrors for UX.

Leaderboard uses cumulative tokens (totalTokensEarned). Game resets per intermission; cumulative persists in memory for process lifetime.

Swap the in-memory store for Redis/Postgres if you want persistence across restarts.

pgsql
Copy code

---

## What’s implemented and where

- **Port 8005**: in `server.js`, `server.listen(8005)`.
- **WebSockets**: native `ws` with a single topic; messages are typed JSON (`hello`, `snapshot`, `question`, `answer`, etc.).
- **Reconnect & resume**: `localStorage` holds `sessionId` + `name`. On connect, server returns a **snapshot** with current round, question, time remaining, tokens, leaderboard, and event log.
- **Auto-refresh after 10s down**: client stores a disconnect timestamp and reloads if it stays down >10s.
- **Token logic**: 5 correct answers in a category → earn that token; broadcast token events. All 6 tokens → winner, modal, confetti, 20s intermission → new game.
- **Wrong answer lockout**: client gets `answer_result {correct:false}` and disables further answers until next round; server also enforces `lockedUntilNext`.
- **Stale question safety**: If a new round started during refresh, the server replies `stale_round`, and the client clears local answer state and waits for new `snapshot/question`.

