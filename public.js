import { CONFIG } from "./config.js";
import {
  configured, initFirebase, syncClock, now, esc, money, ms, fmtLeft, fmtDate, fmtTime,
  normalizePhone, maskedBidder, lotState, bidRange,
} from "./common.js";

const $ = (s) => document.querySelector(s);
const state = {
  fb: null,
  uid: null,
  user: null,
  me: undefined,      // профіль учасника: undefined — ще завантажується, null — не зареєстрований
  lots: new Map(),
  lotsLoaded: false,
  openId: null,
  bids: [],
  media: new Map(),   // lotId -> [фото]
  photoIdx: 0,
  unsubBids: null,
  busy: false,
  pending: null,      // ставка, яку робитимемо одразу після реєстрації
};

// ---------- Тексти ----------
$("#title").textContent = CONFIG.title;
document.title = CONFIG.brand ? `${CONFIG.title} — ${CONFIG.brand}` : CONFIG.title;
$("#brand").textContent = CONFIG.brand || "Онлайн-аукціон";
$("#subtitle").textContent = CONFIG.subtitle;
const cd = CONFIG.bidCooldownSec;
$("#rulesList").innerHTML = [
  "Щоб робити ставки, вкажіть ім'я та номер телефону. Їх бачить лише організатор. Один номер телефону — один учасник.",
  "Під час реєстрації придумайте PIN-код із 6 цифр. З номером телефону і цим PIN-кодом можна увійти з іншого телефону чи комп'ютера («Увійти» → «Вже реєструвались») і продовжити свої ставки. Не обирайте прості коди (000000, 111111, 123456, 654321) — сайт їх не прийме. Нікому не повідомляйте PIN: хто його знає, може ставити від вашого імені. Організатор PIN-коди не бачить; якщо забули — зателефонуйте організатору.",
  "Кожна наступна ставка має бути більшою за попередню щонайменше на мінімальний крок лота.",
  "Підняти ціну одразу занадто високо не можна: для кожного лота є максимальне підвищення за одну ставку.",
  "Не можна перебивати власну ставку, поки вона лідирує.",
  `Між вашими ставками має минути щонайменше ${cd} с.`,
  "Якщо ставку зроблено в останні хвилини, час лота подовжується, щоб інші учасники встигли відповісти.",
  "Ставку не можна скасувати. Перемагає найвища ставка на момент завершення таймера, і саме за цим учасником лот залишається.",
  "Організатор телефонує переможцю для підтвердження. Якщо номер вигаданий або учасник відмовляється, ставку анулюють, і лот переходить до попереднього учасника.",
].map((t) => `<li>${esc(t)}</li>`).join("");
$("#footer").innerHTML = `Питання щодо аукціону: <a href="tel:${esc(CONFIG.contactPhone.replace(/[^\d+]/g, ""))}">${esc(CONFIG.contactPhone)}</a>`;

function notice(html, err = false) {
  const n = $("#notice");
  n.innerHTML = html;
  n.classList.toggle("err", err);
  n.hidden = !html;
}

let toastTimer;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 4000);
}

// ---------- Профіль учасника ----------
// Повертає текст помилки або "" — PIN має бути з 6 цифр і не надто простим
function pinProblem(pin) {
  if (!/^\d{6}$/.test(pin)) return "PIN-код має містити рівно 6 цифр.";
  if (/^(\d)\1{5}$/.test(pin)) return "PIN-код занадто простий: не використовуйте шість однакових цифр.";
  const asc = "01234567890", desc = "09876543210";
  if (asc.includes(pin) || desc.includes(pin)) return "PIN-код занадто простий: не використовуйте цифри підряд (123456, 654321).";
  if (/^(\d\d)\1\1$/.test(pin) || /^(\d{3})\1$/.test(pin)) return "PIN-код занадто простий: не використовуйте повтори (121212, 123123).";
  return "";
}
// Вхід з іншого пристрою: номер телефону + PIN. Технічно це акаунт Firebase «пошта + пароль»,
// де пошта утворюється з номера, а пароль — PIN. Ідентифікатор учасника (uid) при цьому не змінюється.
const pinEmail = (phone) => `${phone.replace(/\D/g, "")}@phone.${CONFIG.firebase.authDomain || "auction.local"}`;
const hasPin = () => Boolean(state.user?.email && state.user.email.endsWith(`@phone.${CONFIG.firebase.authDomain || "auction.local"}`));
// Браузер, де раніше входили в адмін-панель (до розділення входів): тут учасник працює під акаунтом адміністратора
const isAdminSession = () => Boolean(state.user && !state.user.isAnonymous && !hasPin());

function meBox(verb = "берете участь") {
  if (!state.me) return "";
  const links = [];
  if (!state.me.lastBidAt) links.push(`<a href="#" data-edit-me>Змінити дані</a>`);
  links.push(hasPin() || isAdminSession() ? `<a href="#" data-logout>Вийти</a>` : `<a href="#" data-set-pin>Встановити PIN для входу з інших пристроїв</a>`);
  const note = isAdminSession()
    ? `<p class="hint" style="margin:0">На цьому пристрої ви увійшли під акаунтом адміністратора, тому PIN тут встановити не можна. Щоб брати участь як звичайний учасник з PIN-кодом, натисніть «Вийти» і зареєструйтесь знову (в адмін-панелі спершу натисніть «Звільнити номер» для свого номера).</p>`
    : "";
  return `<div class="me-box"><span>Ви ${verb} як <b>${esc(state.me.name)}</b></span><span class="me-links">${links.join("")}</span></div>${note}`;
}
const loginHint = `<p class="hint" style="margin:0">Перед першою ставкою потрібно вказати ім'я та телефон. Вже реєструвались на іншому пристрої? <a href="#" data-login>Увійти</a></p>`;

// ---------- Список лотів ----------
function visibleLots() {
  return [...state.lots.values()]
    .filter((l) => !l.hidden)
    .sort((a, b) => {
      // Спершу ті, що тривають, потім майбутні, наприкінці завершені
      const rank = { soon: 0, live: 0, upcoming: 1, ended: 2 };
      const sa = lotState(a), sb = lotState(b);
      if (rank[sa.key] !== rank[sb.key]) return rank[sa.key] - rank[sb.key];
      return sa.key === "ended" ? sb.target - sa.target : sa.target - sb.target;
    });
}

function renderGrid() {
  const g = $("#grid");
  if (!state.lotsLoaded) { g.innerHTML = `<div class="empty">Завантаження…</div>`; return; }
  const lots = visibleLots();
  if (!lots.length) { g.innerHTML = `<div class="empty">Лотів поки немає. Загляньте трохи пізніше.</div>`; return; }
  g.innerHTML = lots.map((l) => {
    const st = lotState(l);
    const img = l.cover ? `<img src="${esc(l.cover)}" alt="" loading="lazy">` : `<div class="noimg">Без фото</div>`;
    const priceLabel = st.key === "ended" ? (l.leaderUid ? "Продано за" : "Без ставок") : (l.leaderUid ? "Поточна ставка" : "Стартова ціна");
    return `<a class="card" href="#lot=${encodeURIComponent(l.id)}">
      <div class="thumb">${img}<span class="badge ${st.key}" data-badge="${esc(l.id)}">${st.label}</span></div>
      <div class="card-body">
        <h2 class="card-title">${esc(l.title)}</h2>
        <div class="card-row">
          <div><div class="k">${priceLabel}</div><div class="price">${money(l.leaderUid ? l.currentPrice : l.startPrice)}</div></div>
          <div style="text-align:right"><div class="k">${st.key === "ended" ? "Завершено" : st.key === "upcoming" ? "До початку" : "До кінця"}</div>
            <div class="timer ${st.key}" data-ends="${st.target}">${st.key === "ended" ? fmtDate(ms(l.endsAt)) : fmtLeft(st.left)}</div></div>
        </div>
        <div class="k">${st.key === "upcoming" ? `Старт ${fmtDate(st.target)}` : l.bidCount ? `Ставок: ${l.bidCount}` : "Ставок ще немає"}</div>
      </div>
    </a>`;
  }).join("");
}

// ---------- Сторінка лота ----------
function route() {
  const m = /^#lot=(.+)$/.exec(location.hash);
  const id = m ? decodeURIComponent(m[1]) : null;
  if (id !== state.openId) {
    state.openId = id;
    state.photoIdx = 0;
    state.bids = [];
    if (state.unsubBids) { state.unsubBids(); state.unsubBids = null; }
    if (id && state.fb) subscribeBids(id);
    if (id && state.fb) loadMedia(id);
    if (id) track(id);
    window.scrollTo(0, 0);
  }
  $("#listView").hidden = Boolean(id);
  $("#lotView").hidden = !id;
  render();
}

function render() {
  if (!state.openId) { renderGrid(); return; }
  const lot = state.lots.get(state.openId);
  if (!lot || lot.hidden) {
    if (state.lotsLoaded) { $("#panel").innerHTML = `<p>Лот не знайдено.</p>`; $("#galleryMain").innerHTML = ""; $("#galleryThumbs").innerHTML = ""; $("#lotDesc").hidden = true; }
    return;
  }
  renderGallery(lot);
  const d = $("#lotDesc");
  d.hidden = !lot.description;
  d.innerHTML = `<h2>Опис</h2>${esc(lot.description || "")}`;
  renderPanel(lot);
}

function renderGallery(lot) {
  const photos = state.media.get(lot.id) || (lot.cover ? [lot.cover] : []);
  const i = Math.min(state.photoIdx, Math.max(photos.length - 1, 0));
  $("#galleryMain").innerHTML = photos.length ? `<img src="${esc(photos[i])}" alt="${esc(lot.title)}">` : `<span class="k">Без фото</span>`;
  $("#galleryThumbs").hidden = photos.length < 2;
  $("#galleryThumbs").innerHTML = photos.map((p, k) => `<button type="button" data-photo="${k}" aria-current="${k === i}" aria-label="Фото ${k + 1}"><img src="${esc(p)}" alt=""></button>`).join("");
}

function cooldownLeft() {
  const last = ms(state.me?.lastBidAt);
  return last ? Math.max(0, last + cd * 1000 - now()) : 0;
}

function renderPanel(lot) {
  const st = lotState(lot);
  const { min, max, hasLeader } = bidRange(lot);
  const iLead = hasLeader && lot.leaderUid === state.uid;
  const ended = st.key === "ended";
  const upcoming = st.key === "upcoming";

  let status = "";
  let controls = "";
  if (ended) {
    if (!hasLeader) status = `<div class="state info">Аукціон за цим лотом завершено. Ставок не було.</div>`;
    else if (iLead) status = `<div class="state ok">Вітаємо! Ви виграли цей лот за ${money(lot.currentPrice)}. Організатор зателефонує вам найближчим часом.</div>`;
    else status = `<div class="state info">Аукціон завершено. Переможець: <b>${esc(maskedBidder(lot.leaderName, lot.leaderPhoneTail))}</b> — ${money(lot.currentPrice)}.</div>`;
  } else if (!state.fb) {
    controls = "";
  } else if (state.me === undefined) {
    controls = `<p class="hint">Завантаження…</p>`;
  } else if (upcoming) {
    status = `<div class="state info">Ставки приймаються з ${fmtDate(st.target)}. Зареєструватись можна вже зараз, щоб на старті не гаяти часу.</div>`;
    controls = state.me
      ? meBox("зареєстровані")
      : `<button class="btn primary block" type="button" data-register>Зареєструватись заздалегідь</button>
         <p class="hint" style="margin:0;text-align:center">Вже реєструвались на іншому пристрої? <a href="#" data-login>Увійти</a></p>`;
  } else if (state.me && state.me.blocked) {
    status = `<div class="state warn">Вашу участь в аукціоні призупинено організатором. Зателефонуйте: ${esc(CONFIG.contactPhone)}.</div>`;
  } else {
    if (iLead) status = `<div class="state ok">Ваша ставка лідирує. Якщо її переб'ють, тут з'явиться повідомлення.</div>`;
    else if (state.me && state.bids.some((b) => b.uid === state.uid && !b.cancelled)) status = `<div class="state warn">Вашу ставку перебили. Можете підняти ціну.</div>`;

    if (iLead) {
      controls = meBox();
    } else {
    const quick = [];
    const steps = hasLeader ? [1, 2, 5] : [0, 1, 3];
    for (const k of steps) {
      const amt = (hasLeader ? lot.currentPrice : lot.startPrice) + k * lot.minStep;
      if (amt >= min && amt <= max && !quick.includes(amt)) quick.push(amt);
    }
    const cdl = cooldownLeft();
    const dis = iLead || state.busy || cdl > 0 ? "disabled" : "";
    controls = `
      <div class="quick">${quick.map((a) => `<button class="btn ${a === min ? "primary" : ""}" type="button" data-bid="${a}" ${dis}>${money(a)}<small>${a === lot.startPrice && !hasLeader ? "старт" : "+" + money(a - (hasLeader ? lot.currentPrice : lot.startPrice))}</small></button>`).join("")}</div>
      <form class="field" id="customBid">
        <label for="customAmt">Своя сума</label>
        <div class="row">
          <input class="input" id="customAmt" type="number" inputmode="numeric" min="${min}" max="${max}" step="1" placeholder="від ${min} до ${max}" ${dis}>
          <button class="btn dark" type="submit" ${dis}>Поставити</button>
        </div>
        <span class="hint">Мінімум ${money(min)}, максимум ${money(max)} за одну ставку.${cdl > 0 ? ` Наступна ставка через <span data-cooldown>${Math.ceil(cdl / 1000)}</span> с.` : ""}</span>
      </form>
      ${state.me ? meBox() : loginHint}
    `;
    }
  }

  const leaderLine = hasLeader
    ? `<div class="leader">Лідирує: <b>${esc(maskedBidder(lot.leaderName, lot.leaderPhoneTail))}</b>${iLead ? " (ви)" : ""}</div>`
    : upcoming ? "" : `<div class="leader">Ставок ще немає — будьте першим.</div>`;

  const history = state.bids.length ? `
    <div class="history"><h2>Історія ставок</h2><ol>${state.bids.map((b) => `
      <li class="${b.cancelled ? "cancelled" : ""} ${b.uid === state.uid ? "me" : ""}">
        <b>${esc(maskedBidder(b.name, b.phoneTail))}</b><span class="amt">${money(b.amount)}</span>
        <span class="when">${b.createdAt ? fmtTime(ms(b.createdAt)) : ""}${b.cancelled ? " · анульовано" : ""}</span>
      </li>`).join("")}</ol></div>` : "";

  // Зберігаємо введену суму, щоб таймер не стирав її
  const prevAmt = $("#customAmt")?.value;
  $("#panel").innerHTML = `
    <h1>${esc(lot.title)}</h1>
    <div class="stats">
      <div class="stat"><span class="k">${ended ? (hasLeader ? "Фінальна ціна" : "Стартова ціна") : hasLeader ? "Поточна ставка" : "Стартова ціна"}</span><span class="price">${money(hasLeader ? lot.currentPrice : lot.startPrice)}</span></div>
      <div class="stat"><span class="k">${ended ? "Завершено" : upcoming ? "До початку" : "До завершення"}</span><span class="timer ${st.key}" data-ends="${st.target}">${ended ? "—" : fmtLeft(st.left)}</span></div>
      <div class="stat wide"><span class="k">Старт ${money(lot.startPrice)} · крок від ${money(lot.minStep)}${ms(lot.startsAt) ? ` · початок ${fmtDate(ms(lot.startsAt))}` : ""} · ${ended ? "завершився" : "завершення"} ${fmtDate(ms(lot.endsAt))}${lot.antiSnipeSec && !ended ? ` · ставка в останні ${Math.round(lot.antiSnipeSec / 60)} хв подовжує час` : ""}</span></div>
    </div>
    ${leaderLine}
    ${status}
    ${controls}
    ${history}
  `;
  if (prevAmt && $("#customAmt")) $("#customAmt").value = prevAmt;
}

// ---------- Таймер ----------
const lastKey = new Map();
function tick() {
  let needRender = false;
  document.querySelectorAll("[data-ends]").forEach((el) => {
    const left = +el.dataset.ends - now();
    if (left > 0) el.textContent = fmtLeft(left);
    el.classList.toggle("soon", !el.classList.contains("upcoming") && left > 0 && left < 10 * 60 * 1000);
  });
  for (const l of state.lots.values()) {
    const k = lotState(l).key;
    if (lastKey.has(l.id) && lastKey.get(l.id) !== k) needRender = true;
    lastKey.set(l.id, k);
  }
  const cdEl = document.querySelector("[data-cooldown]");
  if (cdEl) {
    const left = cooldownLeft();
    if (left <= 0) needRender = true; else cdEl.textContent = Math.ceil(left / 1000);
  }
  if (needRender) render();
}

// ---------- Firebase ----------
function subscribeBids(lotId) {
  const { fs, db } = state.fb;
  const q = fs.query(fs.collection(db, "lots", lotId, "bids"), fs.orderBy("amount", "desc"), fs.limit(100));
  state.unsubBids = fs.onSnapshot(q, (snap) => {
    state.bids = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (+b.id) - (+a.id));
    render();
  }, (e) => console.error(e));
}

async function loadMedia(lotId) {
  if (state.media.has(lotId)) return;
  const { fs, db } = state.fb;
  try {
    const s = await fs.getDoc(fs.doc(db, "lotMedia", lotId));
    if (s.exists() && Array.isArray(s.data().photos) && s.data().photos.length) {
      state.media.set(lotId, s.data().photos);
      if (state.openId === lotId) render();
    }
  } catch (e) { console.error(e); }
}

async function placeBid(lot, amount) {
  const { fs, db } = state.fb;
  const lotRef = fs.doc(db, "lots", lot.id);
  const meRef = fs.doc(db, "bidders", state.uid);
  state.busy = true; render();
  try {
    await fs.runTransaction(db, async (tx) => {
      const [ls, msnap] = await Promise.all([tx.get(lotRef), tx.get(meRef)]);
      if (!ls.exists()) throw new UserError("Лот не знайдено.");
      if (!msnap.exists()) throw new UserError("Спершу зареєструйтесь.");
      const L = ls.data(), me = msnap.data();
      if (me.blocked) throw new UserError("Вашу участь призупинено організатором.");
      const end = ms(L.endsAt);
      if (ms(L.startsAt) > now()) throw new UserError(`Ставки приймаються з ${fmtDate(ms(L.startsAt))}.`);
      if (end <= now()) throw new UserError("Час для ставок за цим лотом вичерпано.");
      if (L.leaderUid === state.uid) throw new UserError("Ваша ставка вже лідирує.");
      const r = bidRange(L);
      if (amount < r.min) throw new UserError(`Ціна вже змінилась. Мінімальна ставка зараз ${money(r.min)}.`);
      if (amount > r.max) throw new UserError(`Максимальна ставка зараз ${money(r.max)}.`);
      const last = ms(me.lastBidAt);
      if (last && now() - last < cd * 1000) throw new UserError(`Зачекайте ${Math.ceil((last + cd * 1000 - now()) / 1000)} с перед наступною ставкою.`);

      const seq = (L.bidCount || 0) + 1;
      let endsAt = L.endsAt;
      const snipe = (L.antiSnipeSec || 0) * 1000;
      if (snipe && end - now() < snipe) endsAt = fs.Timestamp.fromMillis(Math.max(end + 1000, now() + snipe));

      tx.update(lotRef, {
        currentPrice: amount, bidCount: seq, leaderUid: state.uid, leaderName: me.name,
        leaderPhoneTail: me.phoneTail, lastBidAt: fs.serverTimestamp(), endsAt,
      });
      tx.set(fs.doc(db, "lots", lot.id, "bids", String(seq)), {
        uid: state.uid, name: me.name, phoneTail: me.phoneTail, amount,
        createdAt: fs.serverTimestamp(), cancelled: false,
      });
      tx.update(meRef, { lastBidAt: fs.serverTimestamp() });
    });
    toast(`Ставку ${money(amount)} прийнято!`);
  } catch (e) {
    console.error(e);
    if (e instanceof UserError) toast(e.message);
    else if (e?.code === "permission-denied") toast("Ставку не прийнято: ціна або час уже змінились. Перевірте суму і спробуйте ще раз.");
    else if (e?.code === "unavailable" || e?.code === "failed-precondition") toast("Немає зв'язку із сервером. Перевірте інтернет і спробуйте ще раз.");
    else toast("Не вдалося зробити ставку. Спробуйте ще раз.");
  } finally {
    state.busy = false; render();
  }
}
class UserError extends Error {}

// ---------- Статистика переглядів ----------
// Пишеться в окрему колекцію views. Будь-яка помилка тут ігнорується і не впливає на ставки.
const tracked = new Set();
function track(key) {
  try {
    if (!state.fb || !state.uid || !key || tracked.has(key)) return;
    tracked.add(key);
    const { fs, db } = state.fb;
    fs.setDoc(fs.doc(db, "views", key), { total: fs.increment(1) }, { merge: true }).catch(() => {});
    const seenKey = `auction-seen-${state.uid}-${key}`;
    let seen = false;
    try { seen = localStorage.getItem(seenKey) === "1"; } catch { /* немає сховища */ }
    if (!seen) {
      fs.setDoc(fs.doc(db, "views", key, "visitors", state.uid), { at: fs.serverTimestamp() })
        .then(() => { try { localStorage.setItem(seenKey, "1"); } catch { /* немає сховища */ } }, () => {});
    }
  } catch { /* статистика не критична */ }
}

// ---------- Дії користувача ----------
document.addEventListener("click", (e) => {
  const ph = e.target.closest("[data-photo]");
  if (ph) { state.photoIdx = +ph.dataset.photo; render(); return; }
  const b = e.target.closest("[data-bid]");
  if (b) { askBid(+b.dataset.bid); return; }
  if (e.target.closest("[data-edit-me]")) { e.preventDefault(); openReg(); return; }
  if (e.target.closest("[data-register]")) { state.pending = null; openReg(); return; }
  if (e.target.closest("[data-login]")) { e.preventDefault(); state.pending = null; openReg("login"); return; }
  if (e.target.closest("[data-set-pin]")) { e.preventDefault(); openPin(); return; }
  if (e.target.closest("[data-logout]")) {
    e.preventDefault();
    if (confirm("Вийти з акаунта на цьому пристрої? Щоб повернутися, знадобляться номер телефону і PIN-код.")) state.fb.au.signOut(state.fb.auth);
    return;
  }
  const tab = e.target.closest("[data-tab]");
  if (tab) { setRegTab(tab.dataset.tab); return; }
  if (e.target.closest("[data-close]")) { e.target.closest("dialog").close(); }
});
document.addEventListener("submit", (e) => {
  if (e.target.id !== "customBid") return;
  e.preventDefault();
  const v = Math.round(Number($("#customAmt").value));
  const lot = state.lots.get(state.openId);
  if (!lot || !v) return;
  const { min, max } = bidRange(lot);
  if (v < min || v > max) { toast(`Сума має бути від ${money(min)} до ${money(max)}.`); return; }
  askBid(v);
});
$("#backBtn").addEventListener("click", () => { location.hash = ""; });

function askBid(amount) {
  const lot = state.lots.get(state.openId);
  if (!lot) return;
  if (!state.me) { state.pending = amount; openReg(); return; }
  $("#bidLotName").textContent = lot.title;
  $("#bidAmount").textContent = money(amount);
  const dlg = $("#bidDlg");
  dlg.returnValue = "";
  dlg.onclose = () => { if (dlg.returnValue === "ok") placeBid(lot, amount); };
  dlg.showModal();
}

function setRegTab(tab) {
  document.querySelectorAll("#regTabs [data-tab]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === tab)));
  $("#regForm").hidden = tab !== "reg";
  $("#loginForm").hidden = tab !== "login";
}

function openReg(tab = "reg") {
  const editing = Boolean(state.me);
  $("#regTabs").hidden = editing;
  $("#regTitle").textContent = editing ? "Ваші дані" : "Участь в аукціоні";
  $("#regName").value = state.me?.name || "";
  $("#regPhone").value = state.me?.phone || "";
  // Номер прив'язаний до входу з PIN, тому після встановлення PIN його змінювати не можна
  $("#regPhone").readOnly = editing && hasPin();
  $("#regPinField").hidden = editing;
  $("#regAgreeRow").hidden = editing;
  $("#regPin").value = "";
  $("#regAgree").checked = editing;
  $("#regSubmit").textContent = editing ? "Зберегти" : "Зареєструватись";
  $("#regErr").hidden = true;
  $("#loginErr").hidden = true;
  $("#loginPin").value = "";
  setRegTab(editing ? "reg" : tab);
  $("#regDlg").showModal();
}

function openPin() {
  $("#pinNew").value = ""; $("#pinRepeat").value = ""; $("#pinErr").hidden = true;
  $("#pinDlg").showModal();
}

async function linkPin(phone, pin) {
  const { au, auth } = state.fb;
  const cred = au.EmailAuthProvider.credential(pinEmail(phone), pin);
  const res = await au.linkWithCredential(auth.currentUser, cred);
  state.user = res.user;
}
const pinError = (ex) => {
  const c = ex?.code || "";
  if (c.includes("email-already-in-use") || c.includes("credential-already-in-use")) return `Для цього номера PIN-код уже встановлено. Якщо ви його забули, зателефонуйте організатору: ${CONFIG.contactPhone}.`;
  if (c.includes("weak-password")) return "PIN-код має містити 6 цифр.";
  if (c.includes("network")) return "Немає зв'язку. Перевірте інтернет і спробуйте ще раз.";
  return "Не вдалося встановити PIN-код. Спробуйте ще раз.";
};

$("#pinForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = (m) => { $("#pinErr").textContent = m; $("#pinErr").hidden = false; };
  const pin = $("#pinNew").value.trim();
  if (pinProblem(pin)) return err(pinProblem(pin));
  if (pin !== $("#pinRepeat").value.trim()) return err("PIN-коди не збігаються.");
  if (!state.me) return err("Спершу зареєструйтесь.");
  $("#pinSubmit").disabled = true;
  try {
    await linkPin(state.me.phone, pin);
    $("#pinDlg").close();
    toast("PIN-код встановлено. Тепер ви можете увійти з іншого пристрою.");
    render();
  } catch (ex) { console.error(ex); err(pinError(ex)); }
  finally { $("#pinSubmit").disabled = false; }
});

$("#loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = (m) => { $("#loginErr").textContent = m; $("#loginErr").hidden = false; };
  const phone = normalizePhone($("#loginPhone").value);
  const pin = $("#loginPin").value.trim();
  if (!phone) return err("Вкажіть правильний номер телефону.");
  if (!/^\d{6}$/.test(pin)) return err("PIN-код має містити 6 цифр.");
  const { au, auth, fs, db } = state.fb;
  $("#loginSubmit").disabled = true;
  try {
    const res = await au.signInWithEmailAndPassword(auth, pinEmail(phone), pin);
    state.user = res.user;
    state.uid = res.user.uid;
    const s = await fs.getDoc(fs.doc(db, "bidders", res.user.uid));
    state.me = s.exists() ? s.data() : null;
    $("#regDlg").close();
    toast(state.me ? `Ви увійшли як ${state.me.name}.` : "Ви увійшли.");
    render();
    if (state.pending && state.me) { const a = state.pending; state.pending = null; askBid(a); }
  } catch (ex) {
    console.error(ex);
    const c = ex?.code || "";
    if (c.includes("too-many-requests")) err("Забагато спроб. Зачекайте кілька хвилин і спробуйте знову.");
    else if (c.includes("network")) err("Немає зв'язку. Перевірте інтернет і спробуйте ще раз.");
    else err("Невірний номер або PIN-код. Якщо ви ще не встановлювали PIN, зробіть це на пристрої, з якого реєструвались (посилання «Встановити PIN» біля вашого імені).");
  } finally {
    $("#loginSubmit").disabled = false;
  }
});

$("#regForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = $("#regName").value.trim().replace(/\s+/g, " ");
  const phone = normalizePhone($("#regPhone").value);
  const err = (m) => { $("#regErr").textContent = m; $("#regErr").hidden = false; };
  if (name.length < 2) return err("Вкажіть ім'я та прізвище.");
  if (!phone) return err("Вкажіть правильний номер телефону, наприклад 096 123 45 67.");
  const pin = $("#regPin").value.trim();
  const isNew = !state.me;
  if (isNew && pinProblem(pin)) return err(pinProblem(pin));
  if (!$("#regAgree").checked) return err("Потрібно погодитись з умовами.");
  if (!isNew && hasPin() && phone !== state.me.phone) return err("Номер не можна змінити після встановлення PIN-коду. Зверніться до організатора.");
  const { fs, db } = state.fb;
  const ref = fs.doc(db, "bidders", state.uid);
  $("#regSubmit").disabled = true;
  try {
    const data = { name, phone, phoneTail: phone.slice(-2) };
    const batch = fs.writeBatch(db);
    const phoneRef = fs.doc(db, "phones", phone);
    const claim = { uid: state.uid, createdAt: fs.serverTimestamp() };
    if (state.me) {
      batch.update(ref, data);
      if (state.me.phone !== phone) {
        batch.delete(fs.doc(db, "phones", state.me.phone));
        batch.set(phoneRef, claim);
      }
    } else {
      batch.set(ref, { ...data, createdAt: fs.serverTimestamp(), lastBidAt: null });
      batch.set(phoneRef, claim);
    }
    await batch.commit();
    state.me = { ...(state.me || {}), ...data, lastBidAt: state.me?.lastBidAt ?? null };
    // PIN встановлюємо вже після того, як сервер підтвердив, що номер вільний
    let pinMsg = "";
    if (isNew && !hasPin()) {
      try { await linkPin(phone, pin); } catch (ex) { console.error(ex); pinMsg = " PIN-код не встановлено: " + pinError(ex); }
    }
    $("#regDlg").close();
    toast((isNew ? "Ви зареєстровані." : "Дані збережено.") + pinMsg);
    render();
    if (state.pending) { const a = state.pending; state.pending = null; askBid(a); }
  } catch (ex) {
    console.error(ex);
    if (ex?.code === "permission-denied") err(`Цей номер уже зареєстровано. Якщо це ваш номер, перейдіть на вкладку «Вже реєструвались» і увійдіть з PIN-кодом. Якщо PIN не встановлювали — зателефонуйте організатору: ${CONFIG.contactPhone}.`);
    else err("Не вдалося зберегти. Перевірте інтернет і спробуйте ще раз.");
  } finally {
    $("#regSubmit").disabled = false;
  }
});
$("#regDlg").addEventListener("close", () => { if (!state.me) state.pending = null; });

// ---------- Старт ----------
window.addEventListener("hashchange", route);
setInterval(tick, 1000);
route();

(async () => {
  if (!configured) {
    state.lotsLoaded = true;
    notice("Аукціон ще не налаштовано. Адміністратору: заповніть <code>auction/config.js</code> за інструкцією в <code>auction/README.md</code>.", true);
    render();
    return;
  }
  try {
    await syncClock();
    const fb = await initFirebase();
    state.fb = fb;
    const { fs, au, db, auth } = fb;

    fs.onSnapshot(fs.collection(db, "lots"), (snap) => {
      state.lots = new Map(snap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]));
      state.lotsLoaded = true;
      render();
    }, (e) => { console.error(e); notice("Не вдалося завантажити лоти. Оновіть сторінку.", true); });

    let unsubMe = null;
    au.onAuthStateChanged(auth, (user) => {
      if (unsubMe) { unsubMe(); unsubMe = null; }
      state.uid = user ? user.uid : null;
      state.user = user;
      state.me = undefined;
      if (!user) { au.signInAnonymously(auth).catch((e) => { console.error(e); notice("Не вдалося підключитись до аукціону. Оновіть сторінку.", true); }); return; }
      track("site");
      if (state.openId) track(state.openId);
      unsubMe = fs.onSnapshot(fs.doc(db, "bidders", user.uid), (s) => {
        state.me = s.exists() ? s.data() : null;
        // Акаунт адміністратора без профілю учасника: повертаємось до звичайного анонімного учасника
        if (!state.me && isAdminSession()) { au.signOut(auth); return; }
        render();
      }, () => { state.me = null; render(); });
    });

    if (state.openId) { subscribeBids(state.openId); loadMedia(state.openId); }
  } catch (e) {
    console.error(e);
    notice("Не вдалося підключитись до аукціону. Оновіть сторінку.", true);
  }
})();
