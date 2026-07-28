'use strict';

const ByteArray = imports.byteArray;
const Cairo = imports.cairo;
const { Clutter, Gio, GLib, GObject, Pango, St } = imports.gi;
const Main = imports.ui.main;
const PanelMenu = imports.ui.panelMenu;
const PopupMenu = imports.ui.popupMenu;

const UUID = 'ai-token-bars@fen22.github.io';
const CODEX_DB = GLib.build_filenamev([GLib.get_home_dir(), '.codex', 'state_5.sqlite']);
const CLAUDE_STATUS = GLib.build_filenamev([GLib.get_home_dir(), '.cache', 'claude-token-bar', 'status.json']);
const SQLITE = '/usr/bin/sqlite3';
const TAIL = '/usr/bin/tail';
const REFRESH_SECONDS = 10;
const CODEX_BAR_WIDTH = 86;
const CLAUDE_BAR_WIDTH = 86;
const BAR_HEIGHT = 7;
const CLAUDE_STALE_SECONDS = 120;
const MENU_LABEL_MAX_CHARS = 80;

const COLORS = {
    codex: [0.34, 0.78, 0.52, 1],
    warning: [0.96, 0.77, 0.26, 1],
    danger: [1.0, 0.42, 0.42, 1],
    claude: [0.88, 0.42, 0.18, 1],
    track: [1, 1, 1, 0.22],
};

function formatPercent(value) {
    if (!Number.isFinite(value))
        return 'unknown';

    return `${Math.round(value)}%`;
}

function formatDuration(seconds) {
    if (!Number.isFinite(seconds))
        return 'unknown';

    if (seconds <= 0)
        return 'now';

    let days = Math.floor(seconds / 86400);
    let hours = Math.floor((seconds % 86400) / 3600);
    let minutes = Math.floor((seconds % 3600) / 60);

    if (days > 0)
        return `${days}d ${hours}h`;

    if (hours > 0)
        return `${hours}h ${minutes}m`;

    return `${minutes}m`;
}

// Any text that reaches the popup menu (thread titles, sqlite/JSON error
// text, etc.) can be arbitrarily long or multi-line. Collapse it to a single
// short line so the menu can never grow past a sane size.
function safeLabelText(value, maxChars = MENU_LABEL_MAX_CHARS) {
    let text = String(value === undefined || value === null ? '' : value)
        .replace(/\s+/g, ' ')
        .trim();

    if (text.length > maxChars)
        text = `${text.slice(0, maxChars - 1)}…`;

    return text;
}

function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
}

function numberFrom(value) {
    let number = Number.parseFloat(value);
    return Number.isFinite(number) ? number : NaN;
}

function intFrom(value) {
    let number = Number.parseInt(value);
    return Number.isFinite(number) ? number : 0;
}

function runCommand(argv, cancellable) {
    return new Promise((resolve, reject) => {
        let proc;

        try {
            proc = Gio.Subprocess.new(
                argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
        } catch (error) {
            reject(error);
            return;
        }

        proc.communicate_utf8_async(null, cancellable, (source, result) => {
            try {
                let [, stdout, stderr] = source.communicate_utf8_finish(result);

                if (source.get_exit_status() !== 0)
                    throw new Error((stderr || `${argv[0]} failed`).trim());

                resolve((stdout || '').trim());
            } catch (error) {
                reject(error);
            }
        });
    });
}

function runSql(query, cancellable) {
    return runCommand([SQLITE, '-readonly', '-separator', '\t', CODEX_DB, query], cancellable);
}

function firstLineFields(output) {
    let line = output.split('\n')[0] || '';
    return line.split('\t');
}

function readJsonFile(path, cancellable) {
    return new Promise((resolve, reject) => {
        let file = Gio.File.new_for_path(path);

        file.load_contents_async(cancellable, (source, result) => {
            try {
                let [ok, bytes] = source.load_contents_finish(result);

                if (!ok)
                    throw new Error(`Could not read ${path}`);

                resolve(JSON.parse(ByteArray.toString(bytes)));
            } catch (error) {
                reject(error);
            }
        });
    });
}

async function latestTokenCountFromRollout(path, cancellable) {
    let output = await runCommand([TAIL, '-n', '500', path], cancellable);
    let lines = output.split('\n');

    for (let i = lines.length - 1; i >= 0; i--) {
        let line = lines[i];

        if (line.indexOf('"token_count"') === -1)
            continue;

        try {
            let parsed = JSON.parse(line);
            let payload = parsed.payload || {};

            if (parsed.type === 'event_msg' && payload.type === 'token_count')
                return payload;
        } catch (error) {
            log(`[${UUID}] failed to parse token_count line: ${error.message}`);
        }
    }

    throw new Error(`No token_count event found in ${path}`);
}

function roundedRect(cr, x, y, width, height, radius) {
    let r = Math.min(radius, width / 2, height / 2);

    cr.newSubPath();
    cr.arc(x + width - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + width - r, y + height - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + height - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, Math.PI * 1.5);
    cr.closePath();
}

function setSource(cr, color) {
    cr.setSourceRGBA(color[0], color[1], color[2], color[3]);
}

function createProgressBar(width, color) {
    let bar = new St.DrawingArea({
        style_class: 'ai-token-progress',
        y_align: Clutter.ActorAlign.CENTER,
    });
    bar.set_size(width, BAR_HEIGHT);
    bar._percent = 0;
    bar._fillColor = color;

    bar.connect('repaint', area => {
        let cr = area.get_context();
        let [surfaceWidth, surfaceHeight] = area.get_surface_size();
        let y = Math.floor((surfaceHeight - BAR_HEIGHT) / 2);
        let fillWidth = Math.round(surfaceWidth * clamp(area._percent, 0, 1));

        setSource(cr, COLORS.track);
        roundedRect(cr, 0, y, surfaceWidth, BAR_HEIGHT, BAR_HEIGHT / 2);
        cr.fill();

        if (fillWidth > 0) {
            setSource(cr, area._fillColor);
            roundedRect(cr, 0, y, fillWidth, BAR_HEIGHT, BAR_HEIGHT / 2);
            cr.fill();
        }

        if (cr.$dispose)
            cr.$dispose();
    });

    return { actor: bar, width };
}

function createCodexIcon() {
    let icon = new St.DrawingArea({
        style_class: 'codex-token-icon',
        y_align: Clutter.ActorAlign.CENTER,
    });
    icon.set_size(16, 16);

    icon.connect('repaint', area => {
        let cr = area.get_context();
        let [width, height] = area.get_surface_size();
        let cx = width / 2;
        let cy = height / 2;
        let radius = Math.min(width, height) * 0.39;

        cr.setSourceRGBA(1, 1, 1, 0.95);
        cr.setLineWidth(1.35);

        for (let i = 0; i < 6; i++) {
            let angle = -Math.PI / 2 + i * Math.PI / 3;
            let x = cx + Math.cos(angle) * radius;
            let y = cy + Math.sin(angle) * radius;

            if (i === 0)
                cr.moveTo(x, y);
            else
                cr.lineTo(x, y);
        }

        cr.closePath();
        cr.stroke();

        cr.setLineWidth(1.8);
        cr.arc(cx + 0.9, cy, radius * 0.48, Math.PI * 0.28, Math.PI * 1.72);
        cr.stroke();

        if (cr.$dispose)
            cr.$dispose();
    });

    return icon;
}

function createClaudeIcon() {
    let icon = new St.DrawingArea({
        style_class: 'claude-token-icon',
        y_align: Clutter.ActorAlign.CENTER,
    });
    icon.set_size(16, 16);

    icon.connect('repaint', area => {
        let cr = area.get_context();
        let [width, height] = area.get_surface_size();
        let cx = width / 2;
        let cy = height / 2;
        let radius = Math.min(width, height) * 0.43;

        setSource(cr, COLORS.claude);
        cr.arc(cx, cy, radius, 0, Math.PI * 2);
        cr.fill();

        cr.setSourceRGBA(1, 1, 1, 0.95);
        cr.setLineWidth(1.7);
        cr.arc(cx + 0.9, cy, radius * 0.52, Math.PI * 0.28, Math.PI * 1.72);
        cr.stroke();

        if (cr.$dispose)
            cr.$dispose();
    });

    return icon;
}

function createSourceGroup(icon, progressActor) {
    let group = new St.BoxLayout({
        style_class: 'ai-token-source',
        y_align: Clutter.ActorAlign.CENTER,
    });
    group.add_child(icon);
    group.add_child(progressActor);
    return group;
}

// A popup menu row that can never grow past one line: wrapping is disabled
// and overflow is ellipsized instead of expanding the menu's height/width.
function createInfoItem(text = '') {
    let item = new PopupMenu.PopupMenuItem(safeLabelText(text), { reactive: false });
    item.label.style_class = 'codex-token-menu-label';
    item.label.clutter_text.set_line_wrap(false);
    item.label.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
    return item;
}

function setInfoItemText(item, text) {
    item.label.set_text(safeLabelText(text));
}

const AITokenBars = GObject.registerClass(
class AITokenBars extends PanelMenu.Button {
    _init() {
        super._init(0.0, 'AI Token Bars', false);

        this._timeoutId = 0;

        this._box = new St.BoxLayout({
            style_class: 'ai-token-panel',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._codexBar = createProgressBar(CODEX_BAR_WIDTH, COLORS.codex);
        this._claudeBar = createProgressBar(CLAUDE_BAR_WIDTH, COLORS.claude);

        this._box.add_child(createSourceGroup(createCodexIcon(), this._codexBar.actor));
        this._box.add_child(createSourceGroup(createClaudeIcon(), this._claudeBar.actor));
        this.add_child(this._box);

        this._codexStatusItem = createInfoItem('Loading Codex limit usage...');
        this._codexResetItem = createInfoItem('');
        this._codexSessionsItem = createInfoItem('');

        this._claudeStatusItem = createInfoItem('Loading Claude limit usage...');
        this._claudeResetItem = createInfoItem('');
        this._claudeWeeklyItem = createInfoItem('');

        this._refreshItem = new PopupMenu.PopupMenuItem('Refresh now');

        this.menu.addMenuItem(this._codexStatusItem);
        this.menu.addMenuItem(this._codexResetItem);
        this.menu.addMenuItem(this._codexSessionsItem);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addMenuItem(this._claudeStatusItem);
        this.menu.addMenuItem(this._claudeResetItem);
        this.menu.addMenuItem(this._claudeWeeklyItem);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addMenuItem(this._refreshItem);

        this._refreshItem.connect('activate', () => this._refresh());

        this._refreshInFlight = false;
        this._refreshCancellable = null;
        this._refresh();
        this._timeoutId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            REFRESH_SECONDS,
            () => {
                this._refresh();
                return GLib.SOURCE_CONTINUE;
            }
        );
    }

    destroy() {
        if (this._timeoutId) {
            GLib.Source.remove(this._timeoutId);
            this._timeoutId = 0;
        }

        if (this._refreshCancellable) {
            this._refreshCancellable.cancel();
            this._refreshCancellable = null;
        }

        super.destroy();
    }

    _refresh() {
        if (this._refreshInFlight)
            return;

        this._refreshInFlight = true;
        let cancellable = new Gio.Cancellable();
        this._refreshCancellable = cancellable;

        Promise.all([
            this._refreshCodex(cancellable),
            this._refreshClaude(cancellable),
        ])
            .catch(error => {
                if (!cancellable.is_cancelled())
                    log(`[${UUID}] refresh failed: ${error.message}`);
            })
            .finally(() => {
                if (this._refreshCancellable === cancellable)
                    this._refreshCancellable = null;

                this._refreshInFlight = false;
            });
    }

    async _refreshCodex(cancellable) {
        try {
            let latest = firstLineFields(await runSql(
                "select rollout_path, (select count(*) from threads where archived = 0) " +
                "from threads where archived = 0 order by updated_at desc limit 1;",
                cancellable
            ));

            let rolloutPath = latest[0] || '';
            let openSessions = intFrom(latest[1] || '0');

            if (!rolloutPath)
                throw new Error('Latest Codex thread has no rollout path');

            let tokenCount = await latestTokenCountFromRollout(rolloutPath, cancellable);

            if (cancellable.is_cancelled())
                return;

            let rateLimits = tokenCount.rate_limits || {};
            let primary = rateLimits.primary || {};

            let usedPercent = numberFrom(primary.used_percent);
            let leftPercent = Number.isFinite(usedPercent) ? Math.max(0, 100 - usedPercent) : NaN;
            let resetAt = intFrom(primary.resets_at || '0');
            let resetIn = resetAt ? resetAt - GLib.DateTime.new_now_local().to_unix() : NaN;

            this._setBar(this._codexBar, usedPercent, this._codexColorFor(usedPercent));
            setInfoItemText(this._codexStatusItem, `Codex: ${formatPercent(usedPercent)} used, ${formatPercent(leftPercent)} left`);
            setInfoItemText(this._codexResetItem, `Resets in ${formatDuration(resetIn)}`);
            setInfoItemText(this._codexSessionsItem, `${openSessions} open session${openSessions === 1 ? '' : 's'}`);
        } catch (error) {
            if (cancellable.is_cancelled())
                return;

            log(`[${UUID}] Codex: ${error.message}`);
            this._setBar(this._codexBar, 0, COLORS.codex);
            setInfoItemText(this._codexStatusItem, `Codex usage unavailable: ${error.message}`);
            setInfoItemText(this._codexResetItem, '');
            setInfoItemText(this._codexSessionsItem, '');
        }
    }

    async _refreshClaude(cancellable) {
        try {
            let status = await readJsonFile(CLAUDE_STATUS, cancellable);

            if (cancellable.is_cancelled())
                return;

            let now = GLib.DateTime.new_now_local().to_unix();
            let updatedAt = intFrom(status.updated_at);
            let age = updatedAt ? now - updatedAt : NaN;
            let stale = Number.isFinite(age) && age > CLAUDE_STALE_SECONDS;
            let rateLimits = status.rate_limits || {};
            let fiveHour = rateLimits.five_hour || {};
            let weekly = rateLimits.seven_day || {};
            let context = status.context_window || {};

            let fiveHourUsed = numberFrom(fiveHour.used_percentage);
            let fiveHourResetAt = intFrom(fiveHour.resets_at);
            let fiveHourValid = Number.isFinite(fiveHourUsed) &&
                (!fiveHourResetAt || fiveHourResetAt > now);
            let weeklyUsed = numberFrom(weekly.used_percentage);
            let weeklyResetAt = intFrom(weekly.resets_at);
            let weeklyValid = Number.isFinite(weeklyUsed) &&
                (!weeklyResetAt || weeklyResetAt > now);
            let contextUsed = numberFrom(context.used_percentage);

            let selectedLimit = null;
            if (fiveHourValid) {
                selectedLimit = {
                    usedPercent: fiveHourUsed,
                    source: '5-hour limit',
                };
            }
            if (weeklyValid && (!selectedLimit || weeklyUsed > selectedLimit.usedPercent)) {
                selectedLimit = {
                    usedPercent: weeklyUsed,
                    source: 'weekly limit',
                };
            }

            let usedPercent = selectedLimit ? selectedLimit.usedPercent : contextUsed;
            let source = selectedLimit ? selectedLimit.source : 'context window';
            let leftPercent = Number.isFinite(usedPercent) ? Math.max(0, 100 - usedPercent) : NaN;

            this._setBar(this._claudeBar, usedPercent, COLORS.claude);

            let freshness = stale ? ` · stale ${formatDuration(age)} old` : '';
            setInfoItemText(
                this._claudeStatusItem,
                `Claude: ${formatPercent(usedPercent)} used, ${formatPercent(leftPercent)} left (${source})${freshness}`
            );
            setInfoItemText(
                this._claudeResetItem,
                fiveHourValid
                    ? `5-hour: ${formatPercent(fiveHourUsed)} used · resets in ${formatDuration(fiveHourResetAt - now)}`
                    : ''
            );
            setInfoItemText(
                this._claudeWeeklyItem,
                weeklyValid
                    ? `Weekly: ${formatPercent(weeklyUsed)} used · resets in ${formatDuration(weeklyResetAt - now)}`
                    : ''
            );
        } catch (error) {
            if (cancellable.is_cancelled())
                return;

            log(`[${UUID}] Claude: ${error.message}`);
            this._setBar(this._claudeBar, 0, COLORS.claude);
            setInfoItemText(this._claudeStatusItem, 'Claude usage unavailable: start Claude Code and send one prompt');
            setInfoItemText(this._claudeResetItem, error.message);
            setInfoItemText(this._claudeWeeklyItem, '');
        }
    }

    _setBar(bar, usedPercent, color) {
        let percent = Number.isFinite(usedPercent) ? clamp(usedPercent / 100, 0, 1) : 0;
        bar.actor._percent = percent;
        bar.actor._fillColor = color;
        bar.actor.queue_repaint();
    }

    _codexColorFor(usedPercent) {
        if (!Number.isFinite(usedPercent))
            return COLORS.codex;

        if (usedPercent >= 90)
            return COLORS.danger;

        if (usedPercent >= 70)
            return COLORS.warning;

        return COLORS.codex;
    }
});

let indicator = null;

function init() {
}

function enable() {
    indicator = new AITokenBars();
    Main.panel.addToStatusArea(UUID, indicator);
}

function disable() {
    if (indicator) {
        indicator.destroy();
        indicator = null;
    }
}
