// Pick'em: Google sign-in, coin wagers on game winners, leaderboards.
// Data and all coin math live in Supabase (see supabase/migrations). Leave the
// config empty and the feature stays hidden.
const SUPABASE_URL = 'https://ynycodarqokklyncgzxh.supabase.co';
const SUPABASE_KEY = 'sb_publishable_2NNqadEBVv2nRxHZiYbIIA_bkEz5vEQ'; // publishable (anon) key, safe in the browser

const WAGER_MIN = 10;
const WAGER_MAX = 200;
const WAGER_STEP = 10;
const BOARD_TABS = [
    { key: 'mine', label: 'My picks' },
    { key: 'week', label: 'Weekly' },
    { key: 'month', label: 'Monthly' },
    { key: 'season', label: 'Season' },
    { key: 'playoffs', label: 'Playoffs' }
];

class Pickem {
    constructor(app) {
        this.app = app;
        this.enabled = Boolean(SUPABASE_URL && SUPABASE_KEY && window.supabase?.createClient);
        this.user = null;
        this.profile = null;
        this.picks = new Map();   // gameId -> pick row
        this.drafts = new Map();  // gameId -> { team, wager, lock } not yet saved
        this.saving = new Set();
        this.tab = 'mine';

        this.dom = {
            btn: document.getElementById('pickem-btn'),
            btnLabel: document.getElementById('pickem-btn-label'),
            dialog: document.getElementById('pickem-dialog'),
            account: document.getElementById('pickem-account'),
            tabs: document.getElementById('pickem-tabs'),
            body: document.getElementById('pickem-body'),
            nickDialog: document.getElementById('nickname-dialog'),
            nickForm: document.getElementById('nickname-form'),
            nickInput: document.getElementById('nickname-input'),
            nickError: document.getElementById('nickname-error')
        };

        if (!this.enabled) return;
        this.db = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);
        this.setupUi();
        this.db.auth.onAuthStateChange((_event, session) => {
            const id = session?.user?.id || null;
            if (id === this.user?.id) return;
            this.user = session?.user || null;
            // Supabase warns against awaiting inside this callback
            setTimeout(() => this.onUserChanged(), 0);
        });
    }

    // ------------------------------------------------------------ setup

    setupUi() {
        const { btn, dialog, tabs, account, nickDialog, nickForm } = this.dom;
        btn.hidden = false;
        btn.addEventListener('click', () => this.openDialog());

        tabs.innerHTML = BOARD_TABS.map(t =>
            `<button type="button" role="tab" data-tab="${t.key}">${t.label}</button>`).join('');
        tabs.addEventListener('click', (e) => {
            const tab = e.target.closest('[data-tab]');
            if (tab) this.showTab(tab.dataset.tab);
        });

        dialog.querySelector('.dialog-close').addEventListener('click', () => dialog.close());
        dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
        account.addEventListener('click', (e) => {
            const act = e.target.closest('[data-action]')?.dataset.action;
            if (act === 'signin') this.signIn();
            if (act === 'signout') this.signOut();
            if (act === 'nickname') this.askNickname();
        });

        nickDialog.querySelector('.dialog-close').addEventListener('click', () => nickDialog.close());
        nickForm.addEventListener('submit', (e) => {
            e.preventDefault();
            this.saveNickname();
        });

        // Pick controls live inside game cards
        this.app.dom.grid.addEventListener('click', (e) => {
            const el = e.target.closest('.pick-panel [data-action]');
            if (el) this.onPanelAction(el);
        });
    }

    async onUserChanged() {
        this.picks.clear();
        this.drafts.clear();
        this.profile = null;
        if (this.user) {
            await this.claimDaily(); // also creates the profile on first sign-in
            await this.loadProfile();
            if (!this.profile?.nickname) this.askNickname();
            await this.loadPicks();
        }
        this.updateHeader();
        this.refreshPanels();
        if (this.dom.dialog.open) this.renderDialog();
    }

    signIn() {
        this.db.auth.signInWithOAuth({
            provider: 'google',
            options: { redirectTo: location.origin + location.pathname }
        });
    }

    async signOut() {
        await this.db.auth.signOut();
        this.user = null;
        this.onUserChanged();
    }

    // ------------------------------------------------------------ data

    async loadProfile() {
        const { data, error } = await this.db.from('pickem_profiles')
            .select('nickname, coins, streak').eq('id', this.user.id).maybeSingle();
        if (error) return this.fail(error);
        this.profile = data;
    }

    async claimDaily() {
        const { data, error } = await this.db.rpc('pickem_claim_daily');
        if (error) return this.fail(error);
        const row = data?.[0];
        if (!row) return;
        if (row.claimed) this.app.showToast('Daily bonus: +100 🪙', 'info');
    }

    // Picks for the games on screen
    async loadPicks() {
        const ids = this.app.games.map(g => g.id).filter(id => !this.isMock(id));
        if (!this.user || !ids.length) return;
        const { data, error } = await this.db.from('pickem_picks').select('*').in('game_id', ids);
        if (error) return this.fail(error);
        for (const id of ids) this.picks.delete(id);
        for (const p of data) this.picks.set(p.game_id, p);
    }

    // Called by the app after every render (incl. the 30s refresh)
    async afterRender() {
        if (!this.enabled || !this.user) return;
        await this.loadPicks();
        this.refreshPanels();
    }

    async savePick(game) {
        if (!this.profile?.nickname) return this.askNickname();
        const draft = this.draftFor(game);
        if (!draft.team) return this.app.showToast('Pick a team first.', 'info');

        this.saving.add(game.id);
        this.refreshPanels(game.id);
        const { data, error } = await this.db.rpc('pickem_place_pick', {
            p_game_id: game.id, p_team_id: draft.team, p_wager: draft.wager, p_lock: draft.lock
        });
        this.saving.delete(game.id);

        if (error) {
            this.fail(error);
        } else {
            this.profile.coins = data?.[0]?.balance ?? this.profile.coins;
            this.drafts.delete(game.id);
            await this.loadPicks();
            const team = draft.team === game.home.id ? game.home : game.away;
            this.app.showToast(`Pick saved: ${team.abbr} · ${draft.wager} 🪙`, 'info', 3000);
        }
        this.updateHeader();
        this.refreshPanels();
    }

    async saveNickname() {
        const name = this.dom.nickInput.value.trim();
        const { error } = await this.db.rpc('pickem_set_nickname', { p_nickname: name });
        if (error) {
            this.dom.nickError.textContent = error.message;
            return;
        }
        this.profile.nickname = name;
        this.dom.nickDialog.close();
        this.updateHeader();
        if (this.dom.dialog.open) this.renderDialog();
    }

    // ------------------------------------------------------------ card panel

    isMock(id) { return String(id).startsWith('mock'); }

    draftFor(game) {
        if (!this.drafts.has(game.id)) {
            const p = this.picks.get(game.id);
            this.drafts.set(game.id, {
                team: p?.team_id || null,
                wager: p?.wager || 50,
                lock: p?.is_lock || false
            });
        }
        return this.drafts.get(game.id);
    }

    // Coins available for this game: balance + what's already on it
    budget(game) {
        return (this.profile?.coins || 0) + (this.picks.get(game.id)?.wager || 0);
    }

    // Another game on the same ET day already holds the Lock
    lockUsedElsewhere(game) {
        const day = this.etDay(game.startTime);
        for (const p of this.picks.values()) {
            if (p.is_lock && p.game_id !== game.id && p.pick_date === day) return true;
        }
        return false;
    }

    etDay(ts) {
        return new Date(ts).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    }

    renderPanel(panel, game) {
        if (!panel) return;
        panel.dataset.gameId = game.id;
        if (!this.enabled || this.isMock(game.id)) {
            panel.hidden = true;
            return;
        }
        panel.hidden = false;
        const pick = this.picks.get(game.id);
        const open = game.state === 'pre' && (!game.startTime || new Date(game.startTime) > new Date());

        if (!open) {
            panel.innerHTML = pick ? this.resultHtml(game, pick) : '';
            panel.hidden = !pick;
            return;
        }
        if (!this.user) {
            panel.innerHTML = `<button type="button" class="pick-signin" data-action="signin">
                <i class="fa-brands fa-google" aria-hidden="true"></i> Sign in to pick</button>`;
            return;
        }
        panel.innerHTML = this.editorHtml(game, pick);
    }

    editorHtml(game, pick) {
        const d = this.draftFor(game);
        const budget = this.budget(game);
        const saving = this.saving.has(game.id);

        if (budget < WAGER_MIN) {
            return `<p class="pick-note">Out of coins. Daily coins at midnight ET.</p>`;
        }
        const max = Math.min(WAGER_MAX, budget - (budget % WAGER_STEP));
        if (d.wager > max) d.wager = max;

        const team = (t) => `<button type="button" class="pick-team${d.team === t.id ? ' selected' : ''}"
            data-action="team" data-team="${this.app.escape(t.id)}" aria-pressed="${d.team === t.id}">
            ${this.app.escape(t.abbr)}</button>`;
        const lockOff = this.lockUsedElsewhere(game);
        const dirty = !pick || pick.team_id !== d.team || pick.wager !== d.wager || pick.is_lock !== d.lock;
        const mult = d.lock ? 3 : 2;

        return `
            <div class="pick-teams">${team(game.away)}<span class="pick-vs">to win</span>${team(game.home)}</div>
            <div class="pick-controls">
                <div class="wager" role="group" aria-label="Wager">
                    <button type="button" data-action="minus" aria-label="Less" ${d.wager <= WAGER_MIN ? 'disabled' : ''}>−</button>
                    <span class="wager-amt">${d.wager} 🪙</span>
                    <button type="button" data-action="plus" aria-label="More" ${d.wager >= max ? 'disabled' : ''}>+</button>
                </div>
                <button type="button" class="pick-lock${d.lock ? ' on' : ''}" data-action="lock"
                    aria-pressed="${d.lock}" ${lockOff ? 'disabled title="Lock used today"' : ''}>
                    <i class="fa-solid fa-lock" aria-hidden="true"></i> Lock</button>
                <button type="button" class="pick-save" data-action="save" ${!d.team || !dirty || saving ? 'disabled' : ''}>
                    ${saving ? 'Saving…' : pick ? 'Update' : 'Pick'}</button>
            </div>
            <p class="pick-note">${pick && !dirty
                ? `You: ${this.app.escape(this.abbr(game, pick.team_id))} · ${pick.wager} 🪙${pick.is_lock ? ' · 🔒' : ''}`
                : `Win pays ${d.wager * mult} 🪙${d.lock ? ' (Lock 3x)' : ''}`}</p>`;
    }

    resultHtml(game, pick) {
        const who = `${this.app.escape(this.abbr(game, pick.team_id))} · ${pick.wager} 🪙${pick.is_lock ? ' · 🔒' : ''}`;
        if (pick.result === 'won') return `<p class="pick-result won">✅ ${who} · +${pick.payout} 🪙</p>`;
        if (pick.result === 'lost') return `<p class="pick-result lost">❌ ${who} · −${pick.wager} 🪙</p>`;
        if (pick.result === 'refunded') return `<p class="pick-result">↩️ ${who} · refunded</p>`;
        return `<p class="pick-result"><i class="fa-solid fa-lock" aria-hidden="true"></i> You: ${who}</p>`;
    }

    abbr(game, teamId) {
        return teamId === game.home.id ? game.home.abbr : teamId === game.away.id ? game.away.abbr : '?';
    }

    refreshPanels(onlyId) {
        for (const game of this.app.games) {
            if (onlyId && game.id !== onlyId) continue;
            const panel = this.app.dom.grid.querySelector(`.pick-panel[data-game-id="${CSS.escape(game.id)}"]`);
            this.renderPanel(panel, game);
        }
    }

    onPanelAction(el) {
        const id = el.closest('.pick-panel').dataset.gameId;
        const game = this.app.games.find(g => g.id === id);
        if (!game) return;
        const action = el.dataset.action;
        if (action === 'signin') return this.signIn();
        if (action === 'save') return this.savePick(game);

        const d = this.draftFor(game);
        const max = Math.min(WAGER_MAX, this.budget(game));
        if (action === 'team') d.team = el.dataset.team;
        if (action === 'minus') d.wager = Math.max(WAGER_MIN, d.wager - WAGER_STEP);
        if (action === 'plus') d.wager = Math.min(max, d.wager + WAGER_STEP);
        if (action === 'lock') d.lock = !d.lock;
        this.refreshPanels(id);
    }

    // ------------------------------------------------------------ header + dialog

    updateHeader() {
        const { btnLabel } = this.dom;
        btnLabel.textContent = this.profile ? `${this.profile.coins.toLocaleString()} 🪙` : "Pick'em";
    }

    askNickname() {
        if (!this.user) return;
        this.dom.nickInput.value = this.profile?.nickname || '';
        this.dom.nickError.textContent = '';
        this.dom.nickDialog.showModal();
    }

    openDialog() {
        this.dom.dialog.showModal();
        if (!this.user && this.tab === 'mine') this.tab = 'week';
        this.renderDialog();
    }

    renderDialog() {
        const { account } = this.dom;
        if (this.user && this.profile) {
            const p = this.profile;
            account.innerHTML = `
                <div class="acct-stats">
                    <button type="button" class="acct-nick" data-action="nickname" title="Change nickname">
                        ${this.app.escape(p.nickname || 'Set nickname')} <i class="fa-solid fa-pen" aria-hidden="true"></i></button>
                    <span>${p.coins.toLocaleString()} 🪙</span>
                    <span>🔥 ${p.streak} streak</span>
                </div>
                <button type="button" class="text-btn" data-action="signout">Sign out</button>`;
        } else {
            account.innerHTML = `
                <p>Pick winners, wager coins, climb the board.</p>
                <button type="button" class="text-btn" data-action="signin">
                    <i class="fa-brands fa-google" aria-hidden="true"></i> Sign in with Google</button>`;
        }
        this.showTab(this.tab);
    }

    async showTab(key) {
        if (key === 'mine' && !this.user) key = 'week';
        this.tab = key;
        for (const b of this.dom.tabs.querySelectorAll('[data-tab]')) {
            b.setAttribute('aria-selected', String(b.dataset.tab === key));
            b.hidden = b.dataset.tab === 'mine' && !this.user;
        }
        const body = this.dom.body;
        body.innerHTML = '<div class="spinner"></div>';
        const html = key === 'mine' ? await this.historyHtml() : await this.boardHtml(key);
        if (this.tab === key) body.innerHTML = html;
    }

    async historyHtml() {
        const { data, error } = await this.db.from('pickem_picks')
            .select('team_id, wager, is_lock, result, payout, pickem_games(home_id, home_abbr, away_abbr, start_time)')
            .order('created_at', { ascending: false }).limit(50);
        if (error) return `<p class="pick-note">${this.app.escape(error.message)}</p>`;
        if (!data.length) return `<p class="pick-note">No picks yet. Pick a game from the list.</p>`;

        const rows = data.map(p => {
            const g = p.pickem_games;
            const team = p.team_id === g.home_id ? g.home_abbr : g.away_abbr;
            const date = new Date(g.start_time).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
            const res = { won: `+${p.payout}`, lost: `−${p.wager}`, refunded: '0', pending: '…' }[p.result];
            return `<tr class="r-${p.result}">
                <td>${date}</td>
                <td>${this.app.escape(g.away_abbr)} @ ${this.app.escape(g.home_abbr)}</td>
                <td><strong>${this.app.escape(team)}</strong>${p.is_lock ? ' 🔒' : ''}</td>
                <td class="num">${p.wager}</td>
                <td class="num">${res}</td></tr>`;
        }).join('');
        return `<table class="pick-table"><thead><tr><th>Date</th><th>Game</th><th>Pick</th>
            <th class="num">Bet</th><th class="num">Result</th></tr></thead><tbody>${rows}</tbody></table>`;
    }

    async boardHtml(period) {
        const { data, error } = await this.db.rpc('pickem_leaderboard', { p_period: period });
        if (error) return `<p class="pick-note">${this.app.escape(error.message)}</p>`;
        if (!data.length) return `<p class="pick-note">No graded picks yet for this board.</p>`;

        const rows = data.map(r => `<tr class="${r.is_me ? 'me' : ''}">
            <td class="num">${r.rank}</td>
            <td>${this.app.escape(r.nickname)}</td>
            <td class="num">${r.picks}</td>
            <td class="num ${r.net >= 0 ? 'pos' : 'neg'}">${r.net >= 0 ? '+' : '−'}${Math.abs(r.net)}</td></tr>`).join('');
        return `<table class="pick-table board"><thead><tr><th class="num">#</th><th>Player</th>
            <th class="num">Picks</th><th class="num">Won 🪙</th></tr></thead><tbody>${rows}</tbody></table>`;
    }

    fail(error) {
        console.error('Pickem', error);
        this.app.showToast(error.message || "Pick'em error. Try again.");
    }
}
