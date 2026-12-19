# MSX — Model Semiconductor Exchange

A real-time multiplayer economic strategy game. Teams run chip companies:
they upgrade their Tech and their factory, decide how many chips to make, and
set prices live in front of everyone else, competing for Apple's orders
across 6 rounds. Apple buys the best value for money first.

Stack: **Node.js + Express (static hosting) + Socket.io (real-time sync)**.
Games live in server memory. MSX Cup (accounts, teams, brackets, results)
is saved in Firebase Firestore; sign-in is Firebase Authentication.

## v17 — New economy: Apple buys by value for money; one console for the round

Every number below lives in `engine.js` → `CONFIG`; the server, the browser
(forecast, Analyst) and the bots all read it from there. Sections further
down describe earlier versions; where they disagree with this one, v17 wins.

**A round.** Briefing 30 s → Build 45 s → Produce 35 s → Price 55 s (the
last 20 s sealed: rivals' changes stay hidden) → Results. A phase ends early
when every company has confirmed.

**Apple's order** is fixed for the round: chips per company by round
(45, 47, 50, 52, 55, 58) × companies × the round's news. The news only changes
it at the start of a round, and so do last round's prices: Apple orders
1 + 0.8 × (60% − last round's clearing value) times as many chips, within
±20% (a cheap round grows the market, a dear one shrinks it). With fewer than 4 teams, bots fill the market to
4 companies.

**How Apple buys.** Value for money = your price ÷ Apple's top price for that
chip's Tech; lower is better. Apple takes the best value first, all of each
offer, until the order is full. Offers at the value where the order runs out
share what is left in proportion to the chips they offered. Every seller is
paid its own price. Above the top price Apple buys nothing. The forecast in
the browser runs the same code with the same tie seed, so "if the round ended
now" is exact.

| Tech | 0 | 1 | 2 | 3 | 4 | 5 |
|---|---|---|---|---|---|---|
| Apple's top price | $60 | $78 | $100 | $125 | $155 | $190 |
| Chip cost ($15 + $4 × Tech) | $15 | $19 | $23 | $27 | $31 | $35 |
| Upgrade to this level | – | $2,300 | $3,500 | $5,200 | $7,800 | $11,700 |

Tech upgrades work immediately; several levels can be bought at once.

| Factory level | 0 | 1 | 2 | 3 | 4 | 5 |
|---|---|---|---|---|---|---|
| Chips a round (60 + 60 × level) | 60 | 120 | 180 | 240 | 300 | 360 |
| Upgrade to this level (ready next round) | – | $800 | $1,400 | $2,400 | $4,000 | $6,500 |
| Upkeep a round | $0 | $150 | $350 | $600 | $900 | $1,300 |

Tearing down one level a round costs $200 + $50 × level, and that level's
book value goes with it. Building and tearing down in the same round is not
allowed.

**Chips.** Make 0 up to your factory's capacity each round; ship at most
capacity a round. Unsold chips stay in stock by batch (each batch keeps its
Tech and can have its own price); they count at half the normal chip cost,
minus 10% a round.

**Money.** Loans up to 50% of assets: 5% a round on debt up to half the
limit, 10% above it. Every loan asks for confirmation; if the clock runs out before the
captain confirms, nothing is borrowed (a build that needs a loan is skipped,
the factory makes what cash covers). A company whose debt
goes over its limit enters **restructuring** (no upgrades, loans or stakes;
interest a flat 5%; half upkeep; chips can still be financed up to full
capacity) and leaves it by itself once the debt is back under the limit.
Nobody is eliminated. Half of what a company spends on upgrades stays in its
worth.

**Strategy cards.** Cash Reserve: +$5,000. Innovator: Tech 1 from the start.
Mass Producer: Factory level 1 from the start + $2,000.

**Removed:** the lock-in bonus and the proportional split. Stakes in other
companies work as in v15.

**The screen.** One console for the whole round: the current phase's panels
light up and the rest dim, so nothing jumps between screens. Top bar: phase,
time left, Apple's order, cash. Market table (price and value for money, what
Apple would buy right now, worth), red/blue candle charts per team (worth by
round; live prices during Price), Factory and Tech cards with costs and the
money they take, and isometric blueprints of the factory and the chip that
grow more detailed with every level. Investors sit on the right with the team
chat. A finished upgrade gets a full-screen moment, then flies into its panel
(reduced motion respected). Results show Apple's line (every offer sorted by
value, the order as a line), the round's P&L and the standings. Phones get the
same panels stacked, with the current phase first and the action button fixed
at the bottom.

**Tests.** `node tools/engine-tests.js`, `node tools/match-test.js`,
`node tools/load-test.js`, `node tools/cup-tests.js`,
`node tools/cup-match-test.js`; balance: `node tools/sim.js --games 3000`;
price war (run before any economy change): `node tools/pricewar.js 1200`.
Last run: a team that always dumps 15 points under the market wins 0.09x its
fair share, one that dumps only in round 1 about 1.0x (no exploit); if every
team dumps, prices fall to about 24% of the top price but nobody goes under.

## v16 — MSX Cup: accounts, fixed teams, an automatic bracket

A second site at **`/cup`** (beside the game guide at `/guide`) runs team
tournaments, and an organizer console at **`/cup/admin`** controls them.
Step-by-step setup (Firebase, Render, the day itself), in Korean:
[`CUP-SETUP.md`](CUP-SETUP.md).

**Players.** Sign in with Google or with email and password (an emailed
sign-in link can be turned on too); only emails on the organizer's list get
in, and a password account confirms its email before it can enter, so nobody
can sign in under someone else's listed address. Create a team, share its 6-character code, teammates join with
it. The captain locks the team; locked teams can't change for the whole
tournament, and closing registration locks every complete team and drops
the incomplete ones. When a match opens, "Enter match" seats each player in
their own team (no room codes); a seat stays theirs through refreshes and
dropped connections.

**The bracket.** Every match is one full game of up to 8 teams; the top 4
move on and meet the top 4 of the neighboring match. The bracket is the
smallest of 4, 8, 16, 32, 64… that fits the locked teams (up to 256).
Stages are named by size: Final (4), Semifinal (8), Quarterfinals (16),
otherwise Round of N. Fairness rules:

- Empty places are spread over the first stage's matches so their sizes
  differ by at most one (50 teams: 7,7,6,6,6,6,6,6), instead of a lottery
  of byes. A first match of 4 teams or fewer has nothing to decide: its
  teams move on without playing.
- The draw is random with a recorded seed (the organizer can redraw until
  the first lobby opens).
- Places: team worth, then the company's own value, then revenue, then a
  draw seeded by the match and the team. The game's final table uses the
  same order. Bots fill small matches but never take a place.
- Disqualified teams are placed last and never move on.
- The Final has 4 teams: places 1 to 4, prizes as the organizer sets them.

**Scheduling.** The first stage starts at the time the organizer sets;
later stages that run "by themselves" start a set number of minutes after
the previous stage ends (default: everything up to the Quarterfinals; the
Semifinal and Final wait for the organizer). Lobbies open a few minutes
before; matches start on time even if someone is missing; at most N matches
run at once (the rest wait their turn). After a server restart, lobbies
reopen by themselves and matches that were being played are marked
interrupted: the organizer restarts them or enters the result by hand.

**Organizer console** (`/cup/admin`, for `ADMIN_EMAILS`): create
tournaments; name, notes, prizes; team limits; registration window; start
time; which stages start by themselves; minutes between stages; lobby time;
matches at once; practice round, strategy cards, investing, bots (small
matches are filled to at least 4 companies). Publish, close registration, draw, start or reschedule stages,
watch, pause, restart, enter results; unlock, remove, disqualify teams;
the email list; accounts; a System page with the database, sign-in setup,
a database test and live server load.

**Configuration (Render → Environment).**

| Variable | What it is |
|---|---|
| `FIREBASE_SERVICE_ACCOUNT` | Firebase service-account key (the JSON, or the JSON in base64). Without it nothing is saved. |
| `FIREBASE_WEB_CONFIG` | The web app's `firebaseConfig` (JSON or the pasted snippet). Without it nobody can sign in. |
| `ADMIN_EMAILS` | Organizer email(s), comma-separated. Always allowed to sign in. |
| `SESSION_SECRET` | Optional, 16+ random characters. Otherwise one is made and kept in the database. |
| `CUP_DEV_LOGIN=1` | Local testing only: sign in without a password. Ignored on Render. |
| `CUP_DATA_DIR` | Local testing only: save to files in this folder instead of Firestore. |
| `MSX_WS_DEFLATE=off` | Turns off WebSocket compression (on by default, see below). |
| `MSX_CPU_QUOTA` | The server's CPU share in cores, if the container doesn't report it (the console uses it to suggest how many matches to run at once). |

In Firebase: turn on the Google and Email/Password sign-in providers, add
the site's domain under Authorized domains, and create a Firestore database.
The server only uses collections whose names start with `cup_`. The
organizer picks which ways to sign in the site offers (System page). Two
limits shaped the defaults: Firebase's free plan sends only **5 emailed
sign-in links a day** (so that method is off unless the project is on
Blaze), and Google Workspace for Education blocks students designated as
under 18 from sites their school hasn't approved (so email and password is
always there as well). Inside apps' built-in browsers (KakaoTalk, Instagram…)
Google refuses to sign in; the dialog says so and offers KakaoTalk users a
way out to their browser. Request limits count per account once signed in, and
per network address before that at levels a whole school behind one
address can use.

**Hosting notes.** Games are in memory: a deploy or a restart during a
tournament interrupts the matches being played (don't deploy during one).
A full 32-player match uses roughly 0.05 CPU. A free Render instance has 0.1
CPU, so run about one match at a time there, or switch the instance to a
paid one for the day (Render bills by the second). The console reads the
server's CPU share, suggests how many matches to run at once, and shows the
live load while matches are on. If the database can't be reached, MSX Cup
says so on its pages and retries every 20 seconds; casual games keep working.

**Traffic.** WebSocket compression is back on, in its fast form (zlib
level 1, messages over 1 KB, small window): in `tools/load-test.js` it cuts
traffic about 5x (28 to 6 KB/s per device) for about 1.7x the CPU. Render's
free Hobby workspace includes 5 GB of outbound traffic a month, and without
a payment method going over suspends the service until the next month.
Uncompressed, one full-class match was about 1 GB.

**Tests.** `node tools/cup-tests.js` (bracket for 2–256 teams, full
tournaments with a fake clock, registration, restarts: 3,028 checks) and
`node tools/cup-match-test.js` (a real server: 21 accounts, 10 teams, two
Quarterfinals played over sockets, a restart, Semifinal and Final, prizes,
the email list, server load: 41 checks). The sign-in code was also run
against the Firebase Auth and Firestore emulators: Google, email and
password with verification and reset, emailed links, refusals, restarts.

## v15 — chips by batch, Apple's top price by Tech, more ways to invest, practice round

**The bug that started it.** Chips made at Tech 1 and chips made after an upgrade were one pool, sold at today's Tech premium. A cross-check of everything that touches chips, prices or upgrades found more of the same kind:

1. Older chips sold at the new Tech's price (stock was one pool).
2. Every upgrade revalued the chips in stock: Tech up made unsold chips worth more, Capacity up made them worth less.
3. The automatic 50 chips were made at the start of the round, at the old Tech and cost, and then sold at the new Tech's price after an upgrade in the same round.
4. Apple's flat $90 limit squeezed high-Tech chips: a Tech 5 chip at $90 was a $60 deal, so a Tech 5 team had no room to charge for its quality.
5. The price presets ignored Tech: "Market price" for a Tech 5 team was the Tech 0 going rate, so it undersold.
6. "Market price" was a plain average of offers; it is now what Apple actually paid per chip.
7. Capacity never added volume that mattered: 100 chips at normal cost at Capacity 0 against about 78 sold a round, so nobody ever used overtime (0% of company-rounds).
8. Found by the new tests before release: buying out another company's stake crashed the request; using a teammate's pricing proposal dropped its batch choice; the round-credit and draft lists drew one update late (and could show "undefined").

**Chips by batch.** `team.lots = [{ tech, units, salvage, cost, first, last }]`. A chip keeps the Tech it was made at, and its value for worth (half its normal making cost then). The whole run (automatic 50 + extra) is made when the Produce phase ends, after this round's upgrades, and paid then. In Pricing each player sees **Your chips**: one row per batch with − / + / All / Keep; the price is for chips of your current Tech, and an older batch goes at the same deal for Apple (price × its Tech value ÷ yours), so Apple sees one offer per company. When Apple buys less than is offered, it takes the same share of every batch. Results list what each batch sold for.

**Apple's top price by Tech.** One deal limit for everyone: a $90 deal, so the sticker limit is $90 × (1 + 10% × Tech): $90, $99, $108, $117, $126, $135. Five news events move it for a round (Budget Slack, Rush Order and Emergency Restock up to +25%; Chip Glut and Apple's Value Push down to −15%). The game shows the limit for your chips; prices above it are clamped with a note.

**Capacity.** 60 chips at normal cost at Capacity 0, +30 per level (was 100, +50), most output 1.5× that, overtime at 1.5× cost. Tech is the margin plan, Capacity the volume plan.

**Investing.** From the round after buying, an investor can **sell** a stake to outside investors for its value now minus a 10% fee. A company can **buy back** its shares from any owner at today's share price (what a new investor would pay; never less than the stake's value), with cash. Owning 10% or more gives a **board seat**: that company's cash, chips and live plans in the hidden phases (not its sealed final price). Team worths plus what outside investors hold always equal total company value. Bots sell stakes in companies that stopped growing and buy back when it pays.

**Practice round.** The host picks **Play** or **Practice first**. Practice is round 0: longer phases (45/55/50/65 s), calm news, the guide on (even if switched off), stakes open. Results are marked practice; then every company resets (cash, chips, upgrades, stakes, history; chat kept) and the real match starts with the draft or round 1. After a practice round, round 1 uses the short guide.

**Also.** A new price shows on the live charts after holding 2 s (was 4). All sounds redone with Web Audio (soft attacks, FM bells and mallets, filtered-noise clicks, a short room reverb on a compressed bus; no square or sawtooth waves), measured offline for level and for small speakers. The Analyst knows batches, the ceiling and the new stake moves.

**Balance (simulated, 400 matches each unless noted).**

| | v15 |
|---|---|
| Market price by round | $50.5–51.0, sell-through 86–87% |
| Overtime used | 1–2% of company-rounds (was 0%) |
| Last after round 2 finishes top-2: stakes off / on | 27% / 35% |
| Rank after round 2 vs final (Spearman): stakes off / on | 0.31 / 0.16 |
| Strategy cards win share (fair 25%) | Cash Reserve 22%, Innovator 25%, Mass Producer 28% |
| Bot styles, 1,200 matches (fair 25%) | capacity-minded 30% (v14.1: 28%), balanced 24.5%, tech-minded 21%; mean worth within 0.5% |
| Scripted exploits vs bots | max price, dumping, Tech rush, flooding, hoarding: 0–1% wins |

**Tests.** `tools/engine-tests.js` 45,578 checks (ceiling, batches, split fuzz, stake exits and the value identity); `tools/match-test.js` 130 checks including selling stakes, buy-backs and the practice reset; `tools/load-test.js` 66 checks with 32 players (now also batch offers, stake sales and buy-backs with junk input, and a practice-round room): server 3.7% of one core, about the same data per device as v14.1.

## v14.1 — stable with a full class (32 players, each on their own device)

**What was wrong (all reproduced in tests before fixing).**
- After any dropped connection (phone screen lock, Wi-Fi blip) a page never re-attached to its seat: the screen froze and every tap failed with "not on this team". Host and projector pages had the same gap.
- A phone that reconnected before the server noticed its old connection had died was knocked offline later by that old connection's timeout.
- Leaving a room did not unsubscribe the page, so the old room's clock, phases and results kept arriving and were drawn over the next game. A closed room's timers could even start a new round.
- The seat was saved for the whole browser (localStorage): closing the tab and coming back, or the next student on the same device, landed silently in the old seat; two tabs fought over one seat.
- Every action sent the full state (~18 KB) to every device: about 11 messages a second per phone with a full class, each one redrawing the whole screen; buttons rebuilt mid-tap swallowed taps (90th percentile tap-to-response 2.3 s).
- The phase progress bar animated `width` all match long (layout + paint at 60 fps on every phone), the guide overlay forced a layout on every frame, and projector charts re-measured their canvases on every update.
- One malformed message, or an error while the round's news was decided, crashed the server and every room on it. The room code alone (shown on the projector) gave host controls.

**Server.**
- Every event handler is guarded (bad payloads become `{}`, errors are logged); timers stop with their room; uncaught errors are logged instead of exiting.
- Seats: one page per seat. Joining, hosting or watching anything first detaches the page from what it was in. Reopening a seat elsewhere moves it and tells the old page (`SEAT_TAKEN`). `LEAVE_ROOM` only works for your own seat. A disconnect only clears a seat that is still on that connection. In the lobby, a seat left empty for 90s is released (at once if someone needs the place).
- Rooms: every room event carries `roomCode`; closing a room unsubscribes everyone and stops its timers; a reset sends `GAME_RESET`.
- Host key: `HOST_CREATE_ROOM` returns a secret `hostKey`, and `HOST_REJOIN` requires it. A second host tab takes over with `HOST_TAKEN`.
- State messages: batched (at most one every 250 ms per room; phase changes go out at once), one encoded message per company (seat flags in `you`, keyed by the public `pid`), and only the company rows that changed (`delta` + `order`; full after a join, or on `SYNC_ME`). Rival crews are names only; the stake table is sent only while the stake window is open, and computed from the shared valuation instead of re-solving the ownership system 112 times per update. No WebSocket compression: it doubled the server's CPU with 32 players (4% vs 9% of a core), and the free hosting plan has very little; sending only what changed keeps traffic small instead.

**Pages.**
- Player: the seat lives in the tab (sessionStorage), so a refresh or a dropped connection re-attaches by itself, with a "Reconnecting…" banner while actions wait. A closed tab gets a one-tap **Rejoin** offer on the join screen, never an automatic one. Leave, kick, room closed and reset start from a clean page. Events from any other room are ignored.
- Rendering waits for the next animation frame, unchanged HTML is not rebuilt, the live chart redraws at most twice a second, and a tapped option lights up at once (rolled back if the server refuses).
- Host and projector re-attach after a dropped connection; the projector keeps `?room=` in its address.

**Tests.** `npm run test:load` runs `tools/load-test.js`: 32 players (8 companies × 4) on separate connections, plus host, projector and a second room, playing a whole match at 4× speed with junk payloads, double taps, room hopping, second tabs, reconnect races and flaky networks.

| Full class (32 players), same load | v14 | v14.1 |
|---|---|---|
| Server CPU (Render's free plan gives 10% of one core) | 14.2% of a core | 4.1% |
| State messages per device | 10.4/s, ~22 KB each | 3.6/s, ~7 KB each |
| Data per device | 219 KB/s | 29 KB/s |
| Page busy time per minute: players / host / projector* | 16.5 / 13.9 / 22.6 s | 6.1 / 5.0 / 10.5 s |
| Tap to visible response, median / 90th percentile | 193 ms / 0.5–2.3 s | 25 / 58 ms |
| Leave a room, then join another | old room keeps playing on screen | clean |
| Dropped connection | frozen screen, taps fail | back in the seat by itself |

\* Browser long tasks, measured with 10 pages (host, projector, 8 players) and 24 socket players on one 2-core machine, so absolute numbers are high; the comparison is the point.

## v14 — fixed clocks, captain + proposals, investing between companies, smarter bots

**Timing.** Phases have fixed clocks: Briefing 30s, Invest 40s, Produce 35s, Pricing 50s (the last 15s sealed), strategy draft 40s. A phase ends early only when every company has confirmed it; nobody's clock is cut short any more. The host no longer sets timings or the economy: only room size, the strategy draft and the early lock-in bonus, before the match. `MSX_TIME_SCALE` (tests only) speeds a whole match up.

**Teams.** Roles are gone. The creator is the **captain** and confirms every decision (strategy card, upgrades, production, price). The second player is the **investor** (the captain can hand that job on in the lobby). Everyone else proposes: tapping an option sends it to the team chat with a **Use** button for the captain; proposals also show as initials on the options. Timeout: captain's pick, else the most-proposed option, else the safe default. If the captain is offline, the next player online stands in. Team chat now stays on screen in the lobby, the draft and every phase (a bottom sheet on phones), with one-tap quick messages; the All teams channel is open to everyone (one message per 2s).

**Investing (the comeback mechanic).** From round 2, in Briefing and Invest, the investor can buy new shares in any company worth more than theirs. The cash goes into that company. Price = (value + 2 × last profit) × 1.2; $100–$2,000 a round, cash only; one holder ≤ 25%, outsiders ≤ 49%. Team worth = own company + stakes − the slice others own; summed over all teams it always equals the total company value. Investing is on only if every human company has 2+ players at the start (bots invest too when it's on).

**Economy (engine.js, shared with the browser).**
- Apple's order: ~70 chips per company. It looks at the best deals on the table (average deal price of the cheapest D chips) and orders more when they're cheap (40%–160%). A price cut anywhere can never shrink the order.
- The split: deal = price ÷ (1 + 0.10 × Tech) × (1 − early-lock %); slice ∝ (50 ÷ deal)³; a company that runs out passes the rest of its slice on. No more winner-take-all.
- Tech = price premium only (Apple values the chip 10% more per level; each chip costs $2 more). This is why upgrades cost more per chip and pay back through a better price (the old double benefit is gone).
- Unsold chips count at half their making cost; debt costs 5% a round; upgrades can borrow down to −$3,000.
- Strategy cards: Cash Reserve +$1,100, Innovator Tech 1, Mass Producer Capacity 1 + $100 (balanced by simulation).

**Bots (bots.js).** Profit-maximising and shared with the simulator: Cournot-style production planning against what rivals will bring, pricing that runs the real market for every price and anticipates how unlocked rivals will answer the price they post, upgrades only when the payback beats the cost, stakes only with spare cash and a clear expected return.

**Screens.** The round's news fills the screen, then glides into its strip (reduced motion: a fade). Inputs are text fields that keep only digits; out-of-range numbers are clamped with a message instead of silently failing; long names and big numbers never break the layout. The order board shows each company's live slice of Apple's order and team worth. Results show Apple's order as one bar split between companies, and each company's deal price.

**Tests.** `npm test` runs `tools/engine-tests.js` (~27,000 invariant checks: accounting, caps, monotonicity, value conservation) and `tools/match-test.js` (whole matches over sockets: captain-only confirm, proposals, timeouts, investing rules, junk and huge inputs). `node tools/sim.js all` runs the balance simulations.

## v13 — MSX name, one decision per screen, team votes

**Name.** The game is now **MSX — Model Semiconductor Exchange** (named like MUN). Brand, page titles, landing, host, projector, official site, CSV file names and the AI shock prompt were renamed. `render.yaml` keeps its service name so the existing Render service is untouched.

**One decision per screen.** While a phase is open, the right-hand panel shows only that phase's choice as large option buttons, plus graphs and the order board on the left. Role bars, cash rows, ticket sections and chat are tucked away. Chat opens as a drawer from the **Team chat** button.
- Invest: Skip / Buy Tech / Buy Capacity / Buy both, each with its cost and effect.
- Produce: Standard run / +25 / Fill normal capacity / Maximum, each with cost and chips to sell. You can also type a number.
- Pricing: five price options (near cost, undercut, market, premium, high margin), each with margin per chip and the predicted finish and sales from the in-browser simulator. You can also type a price and quantity.

The results screen shows the settlement bars and value candles. The full tables sit behind a toggle.

**Team votes.** Every member taps an option, and teammates see the votes live as initials.
- The option with the most votes leads; a tie goes to the option picked first, so in a pair the first click stands until both agree on something else.
- The position that runs the phase presses **Confirm**: Investment or Operations for Invest, Production or Operations for Produce, the Sales Lead for Pricing, anyone for Briefing.
- Confirming opens a check dialog showing the vote count and what will be spent.
- During Pricing the leading option is what rivals see on the board. If time runs out, the leading vote is applied.
- The strategy draft works the same way: everyone votes and anyone can lock in, after a confirm dialog.

Server: `TEAM_VOTE`, `STAGE_CONFIRM`, `voteLeader()`, `parseVote()`, `autoApplyVotes()`. Upgrade, offer and lock logic were factored into `buyUpgrade()`, `applyOffer()` and `lockTeam()`, which the old events still use.

## v12 — professional look, preset Analyst questions

**Look.** The whole interface was restyled so it reads as a serious strategy client rather than a kids' game:
- Palette: deep ink background, steel rules, muted brass accent. Up/down/committed colours are desaturated; team colours are muted.
- Shapes: square 2 px corners everywhere. Chamfered frames on the position cards and strategy cards.
- Titles: expanded capitals with tracking. Buttons are outlined in brass with capitals.
- Calm motion: fades and short slides, no bounce.
- Position emblems are framed diamonds with brass line glyphs; strategy cards are engraved line illustrations (`public/js/art.js`, all original).
- Lobby: the position picker is a full-width row of tall cards under a centred title. A free card can be taken by clicking anywhere on it.

**Analyst.** Free typing is gone. The panel shows 3–6 preset questions that change with the phase (lobby, draft, Briefing, Invest, Produce, Pricing, results). Every answer comes from the in-browser simulator or the rules text, so it is always exact, instant and free. The server's `ASSISTANT_ASK` endpoint and `assistant.js` were removed. `ANTHROPIC_API_KEY` is now used only for AI-written market shocks.

## v11 — phases, strategy draft, position emblems

**Why.** First-time players didn't know where to look: every control was live at once, so rounds ended before they understood them. A round now runs as four phases that every company plays at the same time, each showing only its own controls.

**Round flow.** `room.stage` ∈ `briefing → invest → produce → pricing`, then settlement. Each phase gets a share of the round length (`STAGE_SHARE` 8 / 25 / 17 / 50 %, with minimums `STAGE_MIN`); the default 150 s round gives 12 / 38 / 26 / 75 s.
- A phase ends early when every company is ready (`STAGE_READY`; Pricing uses Lock In). So a fast team never waits the full timer.
- **Last call:** when only one company is still deciding, its clock is cut to the later of 15 s or half the phase (once per phase, `STAGE_LAST_CALL`). Slow teams still get enough time; fast teams aren't bored.
- Invest and Produce choices are hidden from rivals until the phase closes, then shown to everyone at once (`STAGE_REVEAL`).
- Who confirms a phase: Briefing = anyone; Invest = `invest` permission; Produce = `production`; Pricing = `lock`.
- The server gates every handler by phase (prices only in Pricing, upgrades only in Invest, production only in Produce).
- Host: **Skip phase** (`HOST_FORCE_SKIP`), **+15 s** (`HOST_EXTEND_TIMER`).

**Strategy draft.** Before round 1, each company picks one card at the same time (30 s, `DRAFT_PICK`). Picks stay hidden until the reveal (`DRAFT_REVEAL`); no pick means a random card.
- Cost Leader: +$1,000 cash.
- Innovator: starts at Tech 1.
- Mass Producer: starts at Capacity 1.

Balance was checked with a draft simulator (≈ 19–21 % win share per pick against a fair 20 %); v14 re-balanced the cards with `tools/sim.js draft`. Host toggle: `strategyDraft`.

**Screens.**
- Player: phase track, one phase card (what to do, who decides it, Ready button, which companies are ready), a phase banner animation when a phase opens, a flip-card reveal when hidden choices are shown, an animated settlement in Apple's buying order, and company-value standings.
- Lobby: position picker with original emblems (`public/js/art.js`).
- Draft screen: three illustrated cards.
- Guide: follows the current phase.
- Phones: the phase card comes first.
- Final round: the settlement stays on screen 9 s before the podium (`FINAL_RESULTS_MS`).
- Host: phase track, draft monitor, ready column.
- Projector: phase banners and reveal tables.

## v10 — sealed window, early-lock bonus, member-chosen roles

**Sealed window.** In the final `sealedSeconds` of a round (default 20, at most a third of the timer, 0 = off), players and the projector see rival figures frozen as they were when the window opened. This covers price, quantity, levels, inventory, production and Apple demand. Lock status stays live. The rank preview and the AI context use the frozen figures too, and upgrade activity is not posted to the feed. It's all enforced in `publicTeam()` / `broadcastState()` on the server, so nothing leaks to a modified client. The host still sees everything. Events: `MARKET_SEALED`; payload flag `sealed`.

**Early-lock bonus.** The first three companies to press Lock In get +3 / +2 / +1 Competitive Score (`LOCK_ORDER_BONUS` in `engine.js`; host toggle `lockBonus`). Teams auto-submitted when the timer ends get nothing. The engine adds `lockBonus` to CS, and the Analyst's simulator mirrors it.

**Roles.** Members pick a role (`PICK_ROLE`). The set depends on team size: 1 = Chief Executive; 2 = Sales Lead + Operations Lead; 3 = Sales + Investment + Production; 4 = + Market Intelligence. Permissions are `price` (price/quantity/accepting proposals), `lock`, `invest`, `production` and `global` (All Teams posting), checked with `canAct()` on every handler. An unclaimed role, or one whose holder is offline, is covered by the team lead (creator / earliest connected). Picks survive team-size changes where possible (`normalizeRoles`). The client receives `myPerms` / `myRole` per socket and `roles` for its own team (names only). It disables controls, shows owner tags on each ticket section and a role bar, and the guide switches to "X handles this" for steps outside your role.

Host settings (Advanced): Sealed window (s), Early-lock bonus. Both can be changed mid-match.

## v9 — settled prices on live charts

The live price charts (the player's Live price action panel and the projector's opening session) record a price only after it has **held for 4 seconds**, or as soon as the company locks in. Typing (4 → 45) and quick − / + clicks no longer draw spikes. The rule is `Candles.settler()` in `candles.js` (`SETTLE_MS = 4000`). The order board's Trend bars use the same settled price. The order board's price column and the order ticket stay live.

## v8 — one chart style, professional wording, English-only

**Charts.** Every chart now uses the projector's candle style: red = closed higher than it opened, blue = lower, grey = flat. `public/js/candles.js` is the shared module (`Candles.chart`, `Candles.board` for one small chart per team on a shared scale, `Candles.deltaBars` for table cells, `Candles.fromSeries`). Charts redraw themselves when their box changes size (a hidden screen, or a window resize). It's used for:
- **Player, Live price action:** one chart per company, one candle per time slice of the round (about 12 per round), built from the live prices.
- **Player order board, Trend column:** up/down bars of each company's last price changes.
- **Final results (player + host):** Company value by round (IPO + R1–R6, using the server's intra-round high/low), Ask price by round (per company), and Market price by round (single chart).
- **Projector, opening session:** each company's price so far as mini candles.

Chart.js is no longer loaded by any page. The package dependency and the `/vendor/chart` route are left in place so the lockfile doesn't change.

**Wording.** The order ticket and guide use trading-desk terms: Inventory & production, Production, Offer qty / Offer all, Unit price, unit cost and unit margin. Teammates' suggestions are now **proposals**, which the captain **accepts** or **declines**.

**English only.** The guide's language toggle is gone and the Analyst always answers in English. The AI is told to reply in English whatever language it's asked in. Korean copy has been removed from the guide, the knowledge base, the guide site and code comments.

## v7 — easier order ticket

Same rules as v5 (separate production order; price/quantity captain-only; production shared), with a less number-heavy layout:

- **Your chips this round.** A bar replaces the unit-cost / made / standard-max boxes: blue = in stock, gold = new chips ordered, orange = overtime, and a dashed line where overtime starts. One legend line under it ("In stock 50 · New 80 (30 overtime) · Room for 20 more"). **Make more** is a − / + stepper (10 at a time; you can also type a number), with its cost beside it.
- **Offer to Apple.** **Sell** (− / +, plus **Sell all**) and **Price** (− / + $1) steppers. One plain sentence replaces the Cap / Margin / Can-sell row, for example: "Each chip costs $15 to make. At $45 you keep $30 per chip sold." It turns red when you'd lose money. The price cap moved into the Price tooltip.
- Leaving a box snaps it into range. The guide follows the new order: make → sell → price.

(v6, where the quantity also set production, was dropped in favour of this.)

## v5 — captain + suggestions, guide timing

**Captain.** On a team, only the captain sets price and quantity (`UPDATE_INPUT` drops price/quantity from anyone else). The captain is `getTeamLeader(team)`: the team's creator, or the earliest connected member while the creator is offline. That's the same person who can post in All Teams. Upgrades, production orders and Lock In stay open to every member.

**Suggestions.** A teammate's price/quantity boxes become a draft (dashed) that syncs don't overwrite. **Suggest** sends it (`TEAM_SUGGEST`; one open suggestion per person, a new one replaces the old). The captain sees each one in the Offer section with **Apply** / **Pass** (`TEAM_SUGGEST_RESOLVE`), and the team channel logs it. Applying sets the numbers and makes the suggester the price/quantity editor, so they get the final-price/quantity points if it's still the number at lock-in. Sending a suggestion counts as a team message for talk points. Suggestions are visible only to the team and the host, and clear each round.

**Guide timing.** The guide's "Lock in now" jump used a fixed 30 s, so a 30 s round skipped straight to it. It now fires at 30 s or a fifth of the round timer, whichever is shorter (minimum 5 s). The Analyst's lock-in reminder uses the same rule. Teammates who aren't the captain get "suggest" wording on the price/quantity steps.

## v4 — step-by-step guide + free-form Analyst

**Guide** (`public/js/coach.js`). The player screen rings the one thing to do next (gold outline) with a small card that says what it is, in English or Korean (switchable on the card; defaults to the browser language). It never blocks the screen, since the round timer is live.

- Round 1 walks through the whole ticket in order, with a light spotlight: news → order board → upgrades → production → price → quantity → Analyst → Lock in → wait.
- Later rounds keep the same order with one-line cards and no dimming.
- It follows the game: locking in (or a teammate locking in) moves past the lock step; with 30 seconds left it jumps to Lock in. The lobby, results and final screens each get a short card too.
- **Guide** in the top bar turns it off or back on (remembered per browser).

**Free-form Analyst** (`assistant.js`, `ASSISTANT_ASK` in `server.js`; removed in v12). The quick-answer buttons still run in the browser, free and instant. Anything typed goes to the server and, if `ANTHROPIC_API_KEY` is set, is answered by Claude Haiku 5.5 (streamed). The model gets:

- a rule sheet generated from `engine.CONFIG` and this room's settings, so it can't drift from the real rules;
- a snapshot built on the server with the same hidden-information rules as the screens (rival cash is never included for players);
- the browser simulator's numbers for that moment (best price, best production order, upgrade what-ifs).

It replies in the language it was asked in, remembers the last few turns, and declines off-topic requests.

Limits (in `assistant.js`): one question per 2.5 s per person, 12 per person per round, 400 per room, and 3,000 per server per day (`ASSISTANT_DAILY_LIMIT`). With no key, or past a limit, the Analyst answers offline as before; its header badge shows **AI** or **Offline**. Optional overrides: `ANTHROPIC_ASSISTANT_MODEL`, and `ANTHROPIC_BASE_URL` for testing against a mock.

Cost: a question is about 4–5k input tokens and a few hundred output tokens. At Haiku 5.5's $0.10 / $0.50 per million tokens, that is roughly $0.0005–0.001 per question, so about $1 per 1,000 questions. This is billed to the API account that owns the key, not to a claude.ai subscription.

## v3 — production cost system

Before v3 chips were free (100 + 50 per Capacity level appeared every round), so prices had no floor. v3 adds a full cost side, balanced with a simulator (then `tools/balance.js`, now `tools/sim.js`; strategy bots × hundreds of matches):

| Rule | Value | Where |
| --- | --- | --- |
| Forced batch every round, paid at round start | 50 chips | `CONFIG.MIN_PRODUCTION` |
| Unit cost | $15 + $2 × Tech − $1 × Capacity (× shock × inflation) | `calcUnitCost` |
| Standard output (normal cost) | 100 + 50 × Capacity | `calcStandardCapacity` |
| Overtime above standard | 1.5× unit cost, up to 1.5× standard | `calcProductionCost`, `calcMaxProduction` |
| Extra production order | set during the round, made + paid at resolution, before Apple buys | `server.js` `resolveRound` |
| Apple max price (price cap) | $90, host-adjustable live | `CONFIG.APPLE_MAX_PRICE` (replaces "3× last Market Price") |
| Price-sensitive demand | 70/team at a $50 average price, × (1 + 0.8 × (50 − avg)/50), 40%–160% | `calcDemandPerTeam` |
| Tech performance bonus | Apple scores price ÷ (1 + 0.08 × Tech); revenue uses the real price | `calcEffectivePrice` |
| Upgrade costs | Tech $1,000, Capacity $800, ×1.5 each | `CONFIG.*_UPGRADE_COST` |
| Company Value | cash + unsold × $10 + 50% of upgrade spend | `calcCompanyValue` |
| New shocks | Wafer Shortage (+30–60% unit cost), Yield Breakthrough (−20–35%) | `getShockTemplates` |

Why the extra rules: with production cost alone, teams under-produce, supply falls below demand, everyone sells at the cap, and the "3× last Market Price" cap tripled every round (simulated Market Price went $148 → $1,546). Apple's max price plus price-sensitive demand give the market a ceiling to match the new cost floor; Market Price now settles around $50–56. The original rules also let a no-investment price strategy win most matches (Tech strategies 0%); cheaper upgrades, 50% book value and the Tech performance bonus bring every strategy into a 20–25% win-rate band (all-in Tech ~7%, intentionally risky).

UI: the order ticket has a Production section (unit cost, forced batch, standard/max, extra order with live cost and overtime warning, margin per chip). Results show units made, production cost and profit. The host can set Apple's max price. The Analyst runs the same cost and demand math and adds "How many to make?".

## v2.1 — what changed in this release

- **Projector view (`/broadcast`) rebuilt as a stock board.** Each company's
  Company Value is drawn as candlesticks, one per round (open = last round's
  close, then production / upgrades / undo / Apple's purchase move close,
  high and low). Red = closed higher, blue = closed lower (Korean
  convention), and chips sold are the volume bars. The server keeps the
  candles (`room.valueCandles`), so a projector opened late still gets the
  whole history.
- **The screen is never empty.** Lobby shows a *Pre-market* view (huge room
  code, join URL, companies listing as they join). Round 1, before any
  candle has closed, shows an *Opening session* view (live price / quantity
  / value per company, lock status, a price line for the session). From
  the first close on, the candle board takes over.
- **Whole UI redesigned** (player, host, projector) as a chip-fab trading
  console: new `style.css`, wafer-map hero on both entry screens
  (`js/wafer.js`), sticky session bar, 3-column trading layout.
  Fonts and Chart.js are now served from `node_modules` (`/vendor/...`)
  instead of Google Fonts / jsdelivr, so school networks that block CDNs
  still work.
- **In-game explanation screens removed.** The auto-opening "How to Play"
  modal, the help button and the explanatory paragraphs are gone. Hover /
  tap tooltips (ⓘ) stay. Long-form rules moved to the official guide site.
- **Official guide site** in `official-site/` — a standalone page you can
  deploy anywhere (Netlify, GitHub Pages). The game also serves it at
  `/guide/`. If you deploy it on its own domain, set `GAME_URL` at the
  bottom of `official-site/index.html` so its Play / Host buttons point to
  the game.
- **MSG Analyst** (`js/analyst.js`) — an assistant built into every screen.
  Its quick-answer buttons run 100% in the browser; free-typed questions use
  Claude when the server has `ANTHROPIC_API_KEY` (see v4 above), otherwise
  they are matched by keyword offline. It ports the
  engine's purchase algorithm, so "best price", "buy Tech?", "rivals" and
  "brief me" are exact simulations on what your team can already see, plus
  a rules knowledge base. Answers in English or Korean (it replies in
  Korean if you type Hangul). The host gets a host-mode version (who hasn't
  locked in, supply vs demand, settings, top contributors).
- **Team name and member name are separate** when creating a team.
  Duplicate member names on one team get a number appended.
- **Contribution tracking.** Every action is attributed to the person who
  took it (`member.stats`, `member.log` in `server.js`). Points: final price
  3, final quantity 2, each kept upgrade 4 (undo removes it from the
  buyer), Lock In 3, edits 0.1 (max 2/round), chat 0.5 team / 1 all-teams
  (max 3/round). Visible to your own team (Contribution tab, per-round
  breakdown on the results screen, MVP at game over) and to the host (live
  panel + "Contribution report (CSV)"). Rival teams only see it after the
  match ends. The activity feed now names the person, e.g.
  "Silicon Tigers (Alex) upgraded Capacity to Lv1".
- **Security fix:** game actions (`UPDATE_INPUT`, `TEAM_INVEST`,
  `TEAM_UNDO_INVEST`, `LOCK_IN`) now require the socket to be seated on that
  team; previously anyone who knew a `teamId` could act for it. Only the
  host socket can post as HOST.
- Player `STATE_SYNC` now includes `weights` (this round's effective scoring
  weights) — not secret, and needed for the Analyst to match the server.
  The projector receives `companyValue` per team (capital itself is still
  never sent to it).

## Run it locally

```
npm install     # first time only
npm start
```

Then open:
- Players: `http://localhost:3000`
- Host dashboard: `http://localhost:3000/host`

## Put it on the internet (one link, works for anyone, anywhere)

`localhost` only works on your own laptop. To get a real `https://...` link
that friends/players anywhere can open, deploy this folder to a free Node.js
host such as **Render** (render.com) — connect this project as a GitHub repo,
create a "Web Service", build command `npm install`, start command
`npm start`. Render (and platforms like it) automatically sets a `PORT`
environment variable, which `server.js` already reads via
`process.env.PORT`, so no code changes are needed.

Free tiers on most platforms spin a server down after ~15 minutes idle and
take ~30–60s to wake back up on the next visit — normal, not a bug. Once
someone's connected, the game itself keeps it awake.

**Do not upload the `node_modules/` folder** — the host installs it for you
from `package.json`. `.gitignore` already excludes it.

## Many independent hosts, many independent rooms — already supported

Every time anyone opens `/host` and clicks "Create room", the server
generates a fresh random 5-character room code and starts a brand new,
fully isolated game state (own teams, own timer, own history). Nothing is
shared between rooms. So any number of hosts around the world can run their
own separate matches on the exact same link at the same time.

A background sweep removes rooms that have sat empty (no host, no players)
for 30+ minutes, so long-running public deployments don't leak memory.

## Feature checklist (maps to the GDD)

- [x] 6-round loop: production → investment → live pricing/negotiation →
      lock-in (with timeout auto-submit) → Apple purchase algorithm → results
- [x] Exact formulas: Price/Tech/Capacity scores, Competitive Score, weighted
      Market Price, division-by-zero guards, Company Value
- [x] Debt allowed (negative capital from investment or poor sales)
- [x] Room codes, lobby, host dashboard (config, pause/resume/force-skip,
      kick, reset, destroy), reconnection by teamId (incl. mid-results/game-over)
- [x] Live "visible bluffing" ticker + moderated negotiation channel, split
      into a private per-team channel and a leader-only All-Teams channel
- [x] Hidden info: capital is only visible to its own team + the host
- [x] Beginner onboarding: "How to Play" modal + inline plain-language hints
- [x] Optional AI bots (Tech/Capacity/Balanced) for solo/small-group testing
- [x] Market Shocks (procedural + optional AI) + live purchase-rank preview
- [x] Team names shown bold, above the cosmetic company name, everywhere
- [x] Upgrade costs escalate 1.5x per purchase; $5,000 starting budget
- [x] Mid-match joins blocked with a clear message + Exit This Room
- [x] Host: kick (with confirm), Destroy Room, live-editable settings
- [x] Post-match charts (Company Value / Price / Market Price by round) +
      one-click CSV export of the full match
- [x] Price ceiling (3x last Market Price) blocks the "type an absurd
      number" exploit while leaving real premium pricing intact
- [x] Undo a Tech/Capacity purchase from the current round, any time
      before Lock In
- [x] Leave Room available after game_over, not just from the lobby
- [x] Real-time price/quantity changes pop + flash a direction arrow on
      the ticker, not just a generic card highlight
- [x] Market Shock banner redesigned to stand out (glow, entrance
      animation, plain-language "impact" line alongside the flavor text)
- [x] Round-winner celebration (money animation + banner) for whichever
      team earned the most revenue that round
- [x] Default Apple demand per team is 70 (was 200) - deliberately below
      the free production floor (100/round) so scarcity, and therefore
      Competitive Score, is real by default instead of everyone selling out
- [x] Total Apple Demand (demand/team × team count) shown live to BOTH the
      host and every player - no one has to look at the host screen to
      understand how big the market they're competing for actually is
- [x] Player screen decluttered: long always-visible explanation
      paragraphs replaced with small ⓘ tooltips (hover on desktop, tap on
      touch); the buttons and live numbers are what's left on screen
- [x] "How to Play" rewritten as 4 short, complete-sentence steps instead
      of a stack of loosely-related paragraphs
- [x] Up to 4 people can share control of one team - the join screen shows
      existing teams with open seats, not just "create new"
- [x] Leave Game is available on every screen, including mid-match, and
      goes through the custom confirm modal (not a browser popup)
- [x] Every confirm/destructive action (Leave, Kick, Destroy Room, Lock In
      with $0 price/qty) uses one shared in-app confirm modal - no native
      `confirm()`/`alert()` anywhere in the app
- [x] Cosmetic company names (Samsung/Intel/etc.) are gone from the player
      join flow entirely - a team has exactly one name, which its creator
      picks. Those identities now exist ONLY as bot display names
      (NVIDIA-Bot, TSMC-Bot, Samsung-Bot)
- [x] Join flow is a 4-step wizard (room code → choose create-or-join →
      the one relevant form) instead of one screen showing everything at
      once, each step with a Back button
- [x] No emoji anywhere in the UI - a small hand-authored SVG icon set
      (`public/js/icons.js`) replaces every place an emoji or bare colored
      dot used to stand in: lock status, Tech/Capacity labels, the round
      header stats, BOT badges, the confirm-modal warning, and each Market
      Shock's category tag
- [x] Negotiation is two channels, not one: a private per-team channel
      (any teammate can post) and an All-Teams channel every team can read
      but only each team's current leader can post in - leadership is
      automatic (whoever's connected earliest on the roster) and hands off
      the instant that person disconnects, no manual assignment needed
- [x] Every locked-in offer, Tech/Capacity purchase, and undo auto-posts a
      one-line "who did what" entry into the All-Teams channel - a
      PUBG-style kill feed for the whole match, bots included
- [x] Ticker cards now flash on a Tech/Capacity level change too (not just
      Price/Qty), plus a gold pulse ring the instant a team locks in - the
      same "just happened" ping now covers nearly every action, not only
      typing
- [x] Undo (Tech/Capacity) redesigned from a barely-visible ghost link into
      a bordered, icon-labeled button grouped tightly with Buy
- [x] Market Shock copy rewritten end-to-end (procedural templates + the
      AI prompt) into one plain cause-and-effect sentence - "a key supplier
      just went dark, so every team makes 40% fewer chips this round" -
      with an explicit banned-jargon list (no "multiplier", "elasticity",
      "weight", etc.) so a reader with zero economics background gets it
      in one pass
- [x] Synthesized sound (Web Audio oscillators, no audio files) + physical
      "juice" feedback (button squish, particle bursts, screen-shake
      reserved for rare moments, numbers that roll instead of snap) wired
      into Buy/Undo/Lock In/chat/tab-switching/Market Shock/round results/
      victory - with a persistent, always-visible mute toggle

## Team names replace "team name + cosmetic company name"

`companyName` is gone from the data model entirely - `team.teamName` is
now the only identity a team has, chosen once by whoever creates it via
`JOIN_ROOM`. Every place that used to show `"CompanyName (teamName)"` now
shows just the team name. Duplicate-name protection (append " 2", " 3", …)
now keys off `teamName` instead. Bots are the one exception: they still
get named from the chip-company list (`NVIDIA-Bot`, `TSMC-Bot`,
`Samsung-Bot`) since that's the one place the flavor still fits, and bots
were never going through the player join flow anyway.

## Custom confirm modal (no native browser popups)

`showConfirm(title, message, confirmLabel, onConfirm, opts)` in both
`player.js` and `host.js` renders a small red-accented in-app modal instead
of calling `confirm()`/`alert()`. `opts.noCancel` turns it into a plain
notice (used for "room closed" / "you were kicked"); `opts.neutral` swaps
the red accent for gold on those non-destructive notices. Every
irreversible action in the app - Leave Game, Kick, Destroy Room, and
locking in at $0 - routes through this one component.

## Multi-person teams (up to 4 people per company)

A "team" is no longer one device. `room.teams[id].members` is an array
(max `engine.CONFIG.MAX_MEMBERS_PER_TEAM`, 4) of
`{ memberId, socketId, memberName, connected }`. All game-affecting actions
(`UPDATE_INPUT`, `TEAM_INVEST`, `TEAM_UNDO_INVEST`, `LOCK_IN`) still target
one shared team object - any connected member can act, last-action-wins,
exactly like a group chat where anyone can type. Capital visibility is
still per-*team* (all of a team's members see their own team's capital;
no other team does), unaffected by how many people are behind it.

Joining flow: entering a room code triggers a read-only `LOOKUP_ROOM` call
that lists teams with open seats (bots excluded - joining a bot doesn't
make sense). Picking one calls `JOIN_ROOM` with that `teamId` but no
`memberId`, which the server treats as "seat this new person on an
existing team" - allowed at *any* match phase, since adding a hand to an
already-playing team doesn't touch production/investment history the way
spawning a brand-new team mid-match would (that path is still lobby-only).
Leaving (`LEAVE_ROOM`) is now also allowed at any phase for the same
reason - it only ever removes one member's seat, never deletes a team's
game state once a match has started, so history/CSV/leaderboard stay
consistent even if a team ends up with zero connected members mid-match.
Each tab stores its own `{roomCode, teamId, memberId, pid}` in sessionStorage
(v14.1; it was localStorage, shared by every tab), so a reload or a dropped
connection restores that specific person's seat rather than looking like a
new join. A closed tab's seat is only offered back ("Rejoin"), never taken
silently.

## Total Apple Demand — visible without the host screen

Every `STATE_SYNC` a player receives now includes `demandPerTeam` (this
round's effective per-team demand, already adjusted for any active shock)
and `totalDemand` (that x the number of teams). The player round-header
shows it directly, with a tooltip explaining the mechanic in one sentence -
so reasoning about "how much can I realistically sell" no longer requires
peeking at `/host`. The host's lobby and live-monitor screens show the
same number, computed the same way, so host and players are always looking
at consistent figures.

## Price ceiling — the anti-exploit fix

The purchase algorithm ranks sellers by score, but when total supply is
*below* total demand, every team's full offer sells regardless of rank -
so a price of $999,999 used to be pure free money as long as nobody
undercut total demand. `engine.calcMaxPrice()` now caps every submitted
price at `PRICE_CEILING_MULTIPLIER` (3x, in `engine.js`) times the last
resolved round's Market Price (or $50 before round 1 has one). The server
clamps this on every keystroke (`UPDATE_INPUT`) and again defensively at
resolution time, so it can't be bypassed from a modified client either.
3x still leaves real room for a genuine "raise the price, take the margin
hit on volume" strategy - it only blocks the absurd end of the range.

## Undo (this round only)

Each team's `roundStartTechLevel`/`roundStartCapacityLevel` are snapshotted
the moment a round starts, and every purchase made during the round is
pushed onto a small per-team ledger with its exact cost. `TEAM_UNDO_INVEST`
pops the last entry, refunds it, and drops the level by one - but only
down to that round's starting level, and only before Lock In. Anything
from a previous round is already permanent and cannot be undone.

## Round timer / demand / market volatility now apply live

Previously, changing "Apple demand per team" or "Round timer" only took
effect if saved while still in the lobby - there was no way to touch them
once a match started. `HOST_UPDATE_CONFIG` now applies those two fields
(plus the new Market Volatility dial) immediately, at any phase, and the
host's live-monitor screen has its own small "Live-adjustable settings"
panel so there's actually a control to reach them mid-match. Everything
else (scoring weights, max teams, Starting Budget, inflation rate) stays
lobby-only, since changing those mid-match wouldn't make sense retroactively.

## Advanced Settings — how the vaguer asks got mapped to concrete controls

Three requested "difficulty knobs" (inflation, consumer price sensitivity,
advertising efficiency) were specified only by name, not by formula. Rather
than inventing three loosely-defined new systems, they were mapped to:

- **Inflation rate per round** — a real new field. Compounds onto every
  Tech/Capacity upgrade's base cost each round (on top of the existing
  1.5x-per-purchase curve).
- **Consumer price sensitivity** — this is just the existing **Price
  weight (Wp)** slider. Turning it up makes price matter more in Apple's
  purchase decision; no new field needed.
- **Advertising efficiency / external-variable difficulty** — folded into
  the new **Market Volatility** dial (0.5x-2.0x), which scales how far
  *every* Market Shock swings away from neutral each round. This is the
  cleanest single proxy for "how harsh are external forces this match"
  without adding an unbalanced fourth stat for players to chase.

"Market size" wasn't added as a separate field either - it's already the
product of **Apple demand per team × number of teams (Max teams)**, both
of which were already configurable.

## Market Shocks (anti-meta-lock system)

Every round rolls exactly one shock that temporarily changes a rule for
that round only — e.g. "Capacity efficiency -40%" or "Apple weighs Tech 2x
this round." It's built in two layers:

1. **Procedural (always on, free, instant)** — 14 hand-written templates in
   `engine.js` (`getShockTemplates`), each with a randomized magnitude
   rolled fresh every time it's picked, and repeat-avoidance against the
   last 4 rounds' titles. This alone gives real variety with zero setup.
2. **AI (optional, richer)** — if `ANTHROPIC_API_KEY` is set, each round
   `server.js` asks Claude (Haiku) to invent a fresh, situation-aware shock
   instead — it's given the match's current average Tech/Capacity/price and
   a list of recently-used titles, so it can react to whatever strategy is
   dominating instead of repeating a fixed pool.

Every shock, from either source, is passed through
`engine.sanitizeShock()`, which clamps every numeric effect into a safe
range no matter what it received. If the API key is missing, the call
fails, times out (7s cap), or returns something unparseable, the game
silently falls back to the procedural layer — nothing ever blocks or
crashes on this.

**To turn on AI shocks:** get a key at console.anthropic.com (separate,
pay-as-you-go billing from a claude.ai subscription), then add it as an
environment variable named `ANTHROPIC_API_KEY` in your host's dashboard
(Render: your service → **Environment** tab → **Add Environment Variable**).
Cost is small per call (a short Haiku request each round) but real. The
lobby screen on `/host` shows whether it's currently active. The same key
also turns on the free-form Analyst (v4).

## Live purchase-rank preview

Deliberately **not** AI — it's `engine.computeLivePreview()`, which re-runs
the exact same `resolveApplePurchase()` used for the real result, on
whatever prices/quantities are currently visible (including everyone's
still-being-typed numbers, since those are already public via the ticker).
It updates on every keystroke with zero network latency and is guaranteed
to match what the real end-of-round resolution will do, because both call
sites share the same effective-weights/effective-demand helpers that fold
in the round's active shock (and now Market Volatility too).

## Basic profanity filter

`engine.containsProfanity()` is a plain word-list check (whole-word match
on normalized text, so "class" never matches "ass"). A blocked message
never reaches the chat log or other players — the sender gets a private
"Message blocked" notice instead. It's intentionally simple: easy to
bypass with creative spelling, good enough for the common case. Swap in a
real moderation API later if stronger coverage matters.

## Icon system (`public/js/icons.js`)

A single dependency-free file: a plain `Icons` global holding ~18 small
hand-authored `<svg>` strings (lock, unlock, undo, cpu, layers, users,
grid, crown, star, alert-triangle, bot, send, plus, dollar, package,
target, trending, clock), each using `stroke="currentColor"` so it always
inherits whatever text color it's dropped into — a badge, a button, a
ticker row — with zero extra wiring. Loaded once via a `<script>` tag on
both `index.html` and `host.html` before their respective `player.js` /
`host.js`, since this project has no bundler. Static markup gets an icon
via `<span class="icon-slot" data-icon="cpu"></span>` plus a one-time
`injectIcons()` call at startup; anything built dynamically in JS (ticker
cards, chat rows, the leaderboard) just concatenates `Icons.xxx` directly
into its template string. Kept entirely separate from `engine.js`'s data
model — a shock's `categoryTag` still drives its icon by lookup on the
client, so the "no emoji, ever" rule stays true at the data layer, not just
visually.

## Two negotiation channels + team leader

`CHAT_MESSAGE` now takes a `channel: 'team' | 'global'` field instead of
always broadcasting room-wide:

- **Team channel** — `team.chatLog`, private to that team. Any connected
  member can post; only that team's own sockets ever receive it.
- **All-Teams channel** — `room.globalChatLog`, visible to every team +
  host. Only that team's current **leader** can post as them (HOST can
  always post). Reading is unrestricted — every teammate sees it, not
  just the leader.

There's no stored/assignable "leader" field. `getTeamLeader(team)` just
returns whichever member is connected earliest in the roster (falling
back to the first member at all if nobody's connected), computed fresh
every time it's needed. That means leadership silently hands off the
moment the current leader disconnects, instead of a classroom's cross-team
negotiation going silent because the one person who could speak for a
team stepped away.

**Deliberate security note:** the raw `memberId` is never sent to other
clients — `JOIN_ROOM` reconnection and `LEAVE_ROOM` trust it as the seat's
secret, so if it leaked it would let anyone take another player's seat.
Seats are identified publicly by `pid`. Likewise the host's `hostKey`
(v14.1) is only ever given to the page that created the room. `amILeader`
(used to gate the composer's own input) is computed server-side per
socket inside `broadcastState`'s existing per-member fan-out and injected
into each connected member's own `STATE_SYNC` payload — never derived
client-side from an ID.

New joins/reconnects get caught up via a `CHAT_SYNC` emit (`{team,
global}` history arrays) right after `JOIN_ROOM`/`HOST_REJOIN` succeeds,
so switching to a channel you haven't looked at yet mid-match doesn't
show a blank log. `HOST_RESET_GAME` clears both logs along with the rest
of the match state.

## Activity feed (kill feed)

Every voluntary Lock In, Tech/Capacity purchase, and undo now also posts
a short system-generated line into the All-Teams channel via
`postActivity()` — "Team Alpha upgraded Tech to Lv2", "Team Beta locked
in — $42 × 80 units" — styled visually distinct from human chat (dim,
monospace, a small icon matching the action). Bots go through the exact
same call, so a match run with AI opponents still has a live feed instead
of a suspiciously quiet channel. Deliberately **not** logged: the
continuous per-keystroke price/quantity typing already has its own
real-time signal (the ticker's flash-on-change), so mirroring every
keystroke into the feed as well would just be noise; only the discrete,
"something just became final" actions post. Auto-submitted stragglers at
round timeout are skipped too — by the time that fires, results are about
to render anyway, so a feed entry has nothing left to react to.

## Plain-language Market Shocks

Every shock's `description` — procedural templates and the AI prompt
alike — now follows one fixed shape: a real-world-sounding cause, then
"so `<plain consequence>`", using only Price/Tech/Capacity/Apple/chips as
game vocabulary. "A key supplier just went dark, so every team makes 40%
fewer chips this round" reads the same to someone who's never taken an
economics class as to someone who has. The AI prompt (`SHOCK_SCHEMA_HINT`
in `server.js`) spells out that same shape plus an explicit banned-word
list (multiplier, elasticity, margin, valuation, efficiency, capex,
weight) so AI-generated shocks can't drift back into finance-report tone.
The numeric summary line (`engine.summarizeShockImpact()`) got the same
treatment — "Price weight +65%" is now "Price matters +65%" — while the
host-only raw multiplier view (`host.js`'s `summarizeEffects()`) keeps
its precise `×1.65`-style notation on purpose, since that one's written
for the teacher running the match, not a 15-year-old reading it once.

## Sound + physical feedback ("juice")

Two small, dependency-free modules loaded before `player.js`/`host.js`:

- **`public/js/sound.js`** — every effect is a synthesized oscillator +
  envelope (`tone(freq, duration, opts)`), not an audio file. No asset to
  host, no CDN, works offline once the page is loaded. 9 effects (`click`,
  `tick`, `buy`, `undo`, `error`, `lockIn`, `shock`, `results`, `victory`),
  each 1-4 `tone()` calls. Respects the browser autoplay policy by lazily
  creating/resuming the `AudioContext` on the page's first `pointerdown`/
  `keydown`. On/off state persists via `localStorage` (this app already
  uses it for reconnection, so it's not a new pattern) and is exposed via
  a fixed mute button (top-right, every screen, `z-index:45` - deliberately
  *below* modals/celebration so those still cover it rather than floating
  on top of a confirm dialog).
- **`public/js/juice.js`** — `squish()`/`shake()`/`flashLevelUp()` (CSS
  class retrigger, remove+reflow+re-add so repeated calls actually restart
  the animation), `countUp()` (ease-out number roll instead of an instant
  snap), `burst()` (a handful of DOM dots flying out from an element and
  fading - the same shape as the existing money-rain celebration,
  generalized to fire from any button).

Wired into: Buy/Undo Tech+Capacity (sound + squish + burst on Buy), Lock In
(sound + squish + a bigger burst - the single most significant click in a
round), sending chat (a deliberately quiet tick, since this fires often),
switching negotiation-channel tabs, a blocked chat attempt, a new Market
Shock landing at round start (sound + a shake on the banner - `shake()` is
saved for genuinely rare/big moments on purpose, not routine actions, so it
still reads as "something happened" when it fires), round results
appearing, and both the round-winner celebration and the final game-over
banner (a real fanfare if your own team won, a calmer tone otherwise, so a
losing team doesn't get an oddly triumphant sting on their loss).

Deliberately not in this pass (needs new server-side state, better done as
its own follow-up): a bottom-up dramatic reveal for the results table,
near-miss ("you missed 1st by 3 points") callouts, and streak/comeback
badges.

## What to expand next

1. **Language.** UI is English-only right now. If the audience is genuinely
   global, the highest-leverage next step is a language picker with a small
   translation table (the "How to Play" modal and control labels are the
   ~40 strings that matter most).
2. **Spectator link.** A read-only URL (ticker + timer + leaderboard, no
   controls) would let a teacher project the match on a screen without
   exposing host controls.
3. **Persistence.** Everything lives in memory, so a server restart wipes
   all in-progress games. Fine for a single class period; add Redis or a
   tiny SQLite file if matches need to survive a deploy or crash.
4. **Always-on hosting.** The free tier's cold-start delay is fine for
   casual use; for a scheduled big event, the ~$7/mo "always on" tier on
   most platforms removes it entirely.
5. **Stronger moderation.** The profanity filter is a basic word list, not
   an NLP system — fine for a classroom, but a real moderation API would
   close the "creative misspelling" gap if this ever goes fully public.
6. **Results-reveal choreography, near-miss callouts, streaks/comebacks.**
   See "Sound + physical feedback" above - the juice layer's hooks are
   already in place, these three need new server-side computation first.
