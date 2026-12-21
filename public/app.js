// Krikbuzz Live client. Plain DOM, no framework. All server text goes through textContent,
// so chat and commentary are never parsed as HTML.
const MATCH_ID = 'demo';
const BUCKETS = ['0-5', '6-10', '11+'];
const FEED_LIMIT = 300;

const $ = (id) => document.getElementById(id);

const state = {
  token: localStorage.getItem('kb_token'),
  user: null,
  innings: null,
  lastSeq: 0,
  seenBalls: new Set(),
  currentOver: null,
  chatIds: new Set(),
  open: null,
  picks: [],
  authMode: 'login',
  ws: null,
  retries: 0,
  reconnectTimer: null,
  simulatorRunning: null,
};

// ---- helpers --------------------------------------------------------------------------

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k in node) node[k] = v;
    else node.setAttribute(k, v);
  }
  for (const c of [].concat(children)) node.append(c);
  return node;
}

async function api(path, { method = 'GET', body, auth = false } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (auth && state.token) headers.authorization = `Bearer ${state.token}`;
  const res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || `Request failed (${res.status}).`);
    err.status = res.status;
    err.code = data.error;
    throw err;
  }
  return data;
}

const setText = (node, text) => { node.textContent = text; };

// ---- account --------------------------------------------------------------------------

function renderAccount() {
  const loggedIn = Boolean(state.user);
  setText($('who'), loggedIn ? state.user.name : '');
  $('auth-toggle').hidden = loggedIn;
  $('logout').hidden = !loggedIn;
  $('admin-bar').hidden = !(loggedIn && state.user.role === 'admin');
}

function showAuth(show) {
  $('auth').hidden = !show;
  $('auth-toggle').setAttribute('aria-expanded', String(show));
  if (show) $('email').focus();
}

function setAuthMode(mode) {
  state.authMode = mode;
  const signup = mode === 'signup';
  $('tab-login').setAttribute('aria-selected', String(!signup));
  $('tab-signup').setAttribute('aria-selected', String(signup));
  $('name-field').hidden = !signup;
  $('name').required = signup;
  $('auth-submit').textContent = signup ? 'Create account' : 'Log in';
  $('password').autocomplete = signup ? 'new-password' : 'current-password';
  $('auth-error').hidden = true;
}

async function loadMe() {
  if (!state.token) return;
  try {
    state.user = (await api('/api/auth/me', { auth: true })).user;
  } catch (err) {
    if (err.status === 401) {
      state.token = null;
      localStorage.removeItem('kb_token');
    }
  }
}

async function onAuthSubmit(e) {
  e.preventDefault();
  const errorBox = $('auth-error');
  errorBox.hidden = true;
  const email = $('email').value.trim();
  const password = $('password').value;
  const name = $('name').value.trim();
  if (!email || password.length < 8 || (state.authMode === 'signup' && !name)) {
    setText(errorBox, 'Enter your email, a password of 8+ characters' + (state.authMode === 'signup' ? ' and a name.' : '.'));
    errorBox.hidden = false;
    return;
  }
  const submit = $('auth-submit');
  submit.disabled = true;
  try {
    const path = state.authMode === 'signup' ? '/api/auth/signup' : '/api/auth/login';
    const body = state.authMode === 'signup' ? { email, password, name } : { email, password };
    const out = await api(path, { method: 'POST', body });
    state.token = out.token;
    state.user = out.user;
    localStorage.setItem('kb_token', out.token);
    $('password').value = '';
    showAuth(false);
    renderAccount();
    refreshPredictions();
    loadChat();
    if (state.user.role === 'admin') refreshScoreboard();
  } catch (err) {
    setText(errorBox, err.message);
    errorBox.hidden = false;
  } finally {
    submit.disabled = false;
  }
}

function logout() {
  state.token = null;
  state.user = null;
  localStorage.removeItem('kb_token');
  renderAccount();
  refreshPredictions();
}

// ---- scoreboard -----------------------------------------------------------------------

const STATUS_LABEL = { live: 'Live', innings_break: 'Innings break', upcoming: 'Starting soon' };

async function refreshScoreboard() {
  try {
    const sb = await api(`/api/matches/${MATCH_ID}/scoreboard`);
    state.innings = sb.innings;
    if (typeof sb.simulatorRunning === 'boolean') {
      state.simulatorRunning = sb.simulatorRunning;
      renderSimButton();
    }
    const pill = $('status-pill');
    setText(pill, STATUS_LABEL[sb.status] ?? sb.status);
    pill.className = `pill${sb.status === 'live' ? ' live' : ''}`;
    if (sb.score) {
      renderScore(sb.score);
    } else {
      setText($('score'), '–');
      setText($('score-meta'), 'Waiting for the first ball.');
    }
  } catch (err) {
    setText($('score-meta'), `Could not refresh the score: ${err.message}`);
  }
}

function renderScore(score) {
  const inn = state.innings;
  setText($('score'), `${score.runs}/${score.wickets}`);
  const bits = [`${score.overs} ov`, `RR ${score.runRate.toFixed(2)}`];
  if (inn) bits.push(`Innings ${inn.number}: ${inn.battingTeam} batting`);
  setText($('score-meta'), bits.join(' · '));
}

function renderSimButton() {
  const btn = $('simulate');
  const running = state.simulatorRunning;
  setText(btn, running ? 'Pause simulator' : 'Start simulator');
  btn.setAttribute('aria-pressed', String(Boolean(running)));
}

async function toggleSimulator() {
  const btn = $('simulate');
  btn.disabled = true;
  try {
    const action = state.simulatorRunning ? 'stop' : 'start';
    const out = await api(`/api/matches/${MATCH_ID}/simulate`, { method: 'POST', body: { action }, auth: true });
    state.simulatorRunning = out.running;
    renderSimButton();
    setText($('admin-msg'), out.running ? 'Simulator running.' : 'Simulator paused.');
  } catch (err) {
    setText($('admin-msg'), err.message);
  } finally {
    btn.disabled = false;
  }
}

// ---- ball feed ------------------------------------------------------------------------

function ballLabel(b) {
  if (b.wicket) return 'W';
  if (b.extraType === 'wide') return 'Wd';
  if (b.extraType === 'noball') return `NB${b.runs ? ` +${b.runs}` : ''}`;
  return String(b.runs);
}

function feedItem(b) {
  const classes = ['ball'];
  if (b.wicket) classes.push('wicket');
  else if (b.extraType) classes.push('extra');
  else if (b.runs >= 4) classes.push('boundary');
  const comm = el('p', { class: b.commentary ? 'comm' : 'comm pending' }, [
    b.commentary ?? 'Commentary on its way…',
  ]);
  const who = `${b.batter} · b ${b.bowler}${b.wicket ? ` · ${b.wicketKind}` : ''}`;
  return el('li', { class: classes.join(' '), dataset: { seq: String(b.seq) } }, [
    el('span', { class: 'over' }, [b.overLabel]),
    el('div', {}, [el('div', {}, [el('span', { class: 'runs' }, [ballLabel(b)]), ' ', el('span', { class: 'who' }, [who])]), comm]),
  ]);
}

function prependFeed(item) {
  const feed = $('feed');
  feed.prepend(item);
  while (feed.children.length > FEED_LIMIT) feed.lastElementChild.remove();
  $('feed-empty').hidden = true;
}

function onBall(b) {
  if (state.seenBalls.has(b.seq)) return;
  state.seenBalls.add(b.seq);
  if (b.seq > state.lastSeq) state.lastSeq = b.seq;
  prependFeed(feedItem(b));
  if (b.score) renderScore(b.score);
  if (b.over !== state.currentOver) {
    // First delivery of a new over: predictions for the next over may have changed.
    state.currentOver = b.over;
    refreshPredictions();
  }
}

function onCommentary(seq, text) {
  const node = $('feed').querySelector(`li[data-seq="${seq}"] .comm`);
  if (node) {
    setText(node, text);
    node.classList.remove('pending');
  }
}

function onInningsEnd(summary) {
  const h = summary?.highlights ?? [];
  const item = el('li', { class: 'innings-end ball' }, [
    el('span', { class: 'over' }, ['End']),
    el('div', {}, [
      el('div', {}, [el('strong', {}, [`Innings ${summary.innings} complete`])]),
      ...h.map((line) => el('p', { class: 'comm' }, [line])),
    ]),
  ]);
  prependFeed(item);
  refreshScoreboard();
}

// ---- live connection ------------------------------------------------------------------

function setConn(text, cls = '') {
  const node = $('conn');
  setText(node, text);
  node.className = `conn ${cls}`.trim();
}

function connect() {
  if (state.ws) return; // already connected or connecting
  clearTimeout(state.reconnectTimer);
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws?matchId=${MATCH_ID}&since=${state.lastSeq}`);
  state.ws = ws;
  setConn('Connecting…');

  ws.onopen = () => {
    state.retries = 0;
    setConn('Live', 'live');
  };
  ws.onmessage = (e) => {
    let msg;
    try {
      msg = JSON.parse(e.data);
    } catch {
      return;
    }
    switch (msg.type) {
      case 'ball': onBall(msg); break;
      case 'commentary': onCommentary(msg.seq, msg.text); break;
      case 'caught_up': refreshScoreboard(); refreshPredictions(); break;
      case 'innings_end': onInningsEnd(msg.summary); break;
      case 'settled': onSettled(msg); break;
      case 'leaderboard': renderLeaderboard(msg.rows); break;
      case 'chat': appendChat(msg); break;
      default: break;
    }
  };
  ws.onclose = () => {
    state.ws = null;
    // Reconnect from the last seq we saw, so the server replays anything we missed.
    const delay = Math.min(10_000, 500 * 2 ** state.retries) + Math.random() * 250;
    state.retries += 1;
    setConn(`Reconnecting in ${Math.round(delay / 1000)}s…`, 'bad');
    state.reconnectTimer = setTimeout(connect, delay);
  };
}

// ---- predictions ----------------------------------------------------------------------

function renderPredictions() {
  const status = $('pred-status');
  const grid = $('buckets');
  grid.replaceChildren();

  if (!state.user) {
    setText(status, 'Log in to predict the next over.');
    renderPicks();
    return;
  }
  if (!state.open) {
    setText(status, 'Predictions are closed right now.');
    renderPicks();
    return;
  }
  const { innings, over } = state.open;
  const mine = state.picks.find((p) => p.innings === innings && p.over === over);
  if (mine) {
    setText(status, `Your pick for over ${over}: ${mine.bucket} runs. It locks when the over starts.`);
  } else {
    setText(status, `Predict the runs in over ${over} (innings ${innings}). It locks when the first ball is bowled.`);
  }
  for (const bucket of BUCKETS) {
    const btn = el('button', {
      type: 'button',
      class: 'bucket',
      'aria-pressed': String(mine?.bucket === bucket),
      disabled: Boolean(mine),
    }, [`${bucket} runs`]);
    btn.addEventListener('click', () => submitPick(bucket));
    grid.append(btn);
  }
  renderPicks();
}

function renderPicks() {
  const list = $('my-picks');
  list.replaceChildren();
  if (!state.user) return;
  if (!state.picks.length) {
    list.append(el('li', {}, [el('span', { class: 'muted' }, ['No picks yet.'])]));
    return;
  }
  for (const p of state.picks.slice(0, 10)) {
    const right = p.settled_at ? `+${p.points}` : 'pending';
    list.append(el('li', {}, [
      el('span', {}, [`Inn ${p.innings}, over ${p.over}: ${p.bucket}`]),
      el('span', { class: 'pts' }, [right]),
    ]));
  }
}

async function refreshPredictions() {
  if (!state.user) {
    state.open = null;
    state.picks = [];
    renderPredictions();
    return;
  }
  try {
    const out = await api(`/api/matches/${MATCH_ID}/predictions`, { auth: true });
    state.open = out.open;
    state.picks = out.predictions;
    renderPredictions();
  } catch (err) {
    if (err.status === 401) logout();
    else setText($('pred-msg'), err.message);
  }
}

async function submitPick(bucket) {
  const msg = $('pred-msg');
  setText(msg, '');
  msg.classList.remove('error');
  if (!state.open) return;
  const { innings, over } = state.open;
  try {
    await api(`/api/matches/${MATCH_ID}/predictions`, {
      method: 'POST',
      auth: true,
      body: { innings, over, bucket },
    });
    setText(msg, `Locked in ${bucket} runs for over ${over}.`);
  } catch (err) {
    setText(msg, err.message);
    msg.classList.add('error');
  }
  refreshPredictions();
}

function onSettled(msg) {
  const status = $('pred-msg');
  setText(status, `Over ${msg.over} went for ${msg.runs} runs (${msg.bucket}). Points are in.`);
  status.classList.remove('error');
  refreshPredictions();
}

// ---- leaderboard ----------------------------------------------------------------------

function renderLeaderboard(rows) {
  const list = $('leaderboard');
  list.replaceChildren();
  $('lb-empty').hidden = rows.length > 0;
  for (const r of rows) {
    list.append(el('li', {}, [
      el('span', { class: 'grow' }, [r.name]),
      el('span', { class: 'pts' }, [`${r.points} pts`]),
    ]));
  }
}

async function loadLeaderboard() {
  try {
    renderLeaderboard((await api(`/api/matches/${MATCH_ID}/leaderboard`)).rows);
  } catch {
    /* the live leaderboard message will fill it in */
  }
}

// ---- chat -----------------------------------------------------------------------------

function appendChat(m) {
  if (state.chatIds.has(m.id)) return;
  state.chatIds.add(m.id);
  const list = $('chat');
  list.append(el('li', {}, [el('div', { class: 'author' }, [m.userName]), el('p', { class: 'text' }, [m.text])]));
  while (list.children.length > 200) list.firstElementChild.remove();
  $('chat-empty').hidden = true;
  list.scrollTop = list.scrollHeight;
}

async function loadChat() {
  try {
    const { messages } = await api(`/api/matches/${MATCH_ID}/chat`);
    $('chat').replaceChildren();
    state.chatIds.clear();
    messages.forEach(appendChat);
    $('chat-empty').hidden = messages.length > 0;
  } catch {
    /* chat stays empty until the live feed sends messages */
  }
}

async function onChatSubmit(e) {
  e.preventDefault();
  const input = $('chat-input');
  const errorBox = $('chat-error');
  errorBox.hidden = true;
  const text = input.value.trim();
  if (!state.user) {
    setText(errorBox, 'Log in to join the chat.');
    errorBox.hidden = false;
    return;
  }
  if (!text) return;
  try {
    await api(`/api/matches/${MATCH_ID}/chat`, { method: 'POST', auth: true, body: { text } });
    input.value = '';
  } catch (err) {
    if (err.status === 401) logout();
    setText(errorBox, err.message);
    errorBox.hidden = false;
  }
}

// ---- ask the match --------------------------------------------------------------------

async function onAskSubmit(e) {
  e.preventDefault();
  const question = $('ask-input').value.trim();
  const out = $('ask-answer');
  if (!question) return;
  setText(out, 'Checking the match data…');
  try {
    const res = await api(`/api/matches/${MATCH_ID}/ask`, { method: 'POST', body: { question } });
    setText(out, res.answer);
  } catch (err) {
    setText(out, err.message);
  }
}

// ---- boot -----------------------------------------------------------------------------

async function loadMatch() {
  $('loading').hidden = false;
  $('load-error').hidden = true;
  try {
    const { match } = await api(`/api/matches/${MATCH_ID}`);
    setText($('match-title'), `${match.teamA} vs ${match.teamB}`);
    $('loading').hidden = true;
    $('match').hidden = false;
    return true;
  } catch {
    $('loading').hidden = true;
    $('load-error').hidden = false;
    return false;
  }
}

async function boot() {
  if (!(await loadMatch())) return;
  await loadMe();
  renderAccount();
  refreshScoreboard();
  loadLeaderboard();
  loadChat();
  refreshPredictions();
  connect();
}

function wire() {
  $('auth-toggle').addEventListener('click', () => showAuth($('auth').hidden));
  $('tab-login').addEventListener('click', () => setAuthMode('login'));
  $('tab-signup').addEventListener('click', () => setAuthMode('signup'));
  $('auth-form').addEventListener('submit', onAuthSubmit);
  $('logout').addEventListener('click', logout);
  $('chat-form').addEventListener('submit', onChatSubmit);
  $('ask-form').addEventListener('submit', onAskSubmit);
  $('simulate').addEventListener('click', toggleSimulator);
  $('retry').addEventListener('click', boot);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('auth').hidden) showAuth(false);
  });
}

wire();
setAuthMode('login');
boot();
