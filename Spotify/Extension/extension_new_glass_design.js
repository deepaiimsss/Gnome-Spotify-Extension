import St from 'gi://St';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';
import Pango from 'gi://Pango';
import Clutter from 'gi://Clutter';
import GdkPixbuf from 'gi://GdkPixbuf';
import Shell from 'gi://Shell';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';

const BUS_NAME = 'org.mpris.MediaPlayer2.spotify';
const W = 340;
const ART = 260;

// Palette
const GREEN = '#1ed760';
const GREEN_HOVER = '#4ae882';
const GREEN_DARK = '#04210f';
const CARD_BG = '#121513';
const BORDER_GLOW = 'rgba(30, 215, 96, 0.5)';
const PANEL_BG = '#141816';
const TRACK_BG = 'rgba(255, 255, 255, 0.16)';
const TEXT_MAIN = '#f5f7f6';
const TEXT_DIM = '#c2cbc6';
const OFF = '#8f9a94';
const ART_BG = '#2a3a30';

const PANEL_MAX_WIDTH = 260;
const MARQUEE_MENU_CHARS = 20;
const MARQUEE_HOLD_TICKS = 8;
const MARQUEE_INTERVAL = 250;
const KNOB = 14;

// Equalizer bars: har bar ki apni speed (rad/s) aur starting phase
const EQ_INTERVAL = 60;
const EQ_MIN = 3;
const EQ_MAX = 16;
const EQ_WAVES = [
    {speed: 6.0, phase: 0.0},
    {speed: 9.5, phase: 1.5},
    {speed: 13.0, phase: 3.0},
    {speed: 7.5, phase: 4.5},
];

// true karke asli blur ka experiment kar sakte ho (risky)
const REAL_BLUR = false;

// Album-art backdrop ke upar ka dark tint
const TINT_TOP = 'rgba(14, 16, 15, 0.62)';
const TINT_BOTTOM = 'rgba(14, 16, 15, 0.95)';

const PLAYER_XML = `
<node>
  <interface name="org.mpris.MediaPlayer2.Player">
    <method name="PlayPause"/>
    <method name="Next"/>
    <method name="Previous"/>
    <method name="SetPosition">
      <arg type="o" direction="in"/>
      <arg type="x" direction="in"/>
    </method>
    <property name="PlaybackStatus" type="s" access="read"/>
    <property name="Metadata" type="a{sv}" access="read"/>
    <property name="Shuffle" type="b" access="readwrite"/>
    <property name="LoopStatus" type="s" access="readwrite"/>
    <property name="Volume" type="d" access="readwrite"/>
  </interface>
</node>`;

const PlayerProxy = Gio.DBusProxy.makeProxyWrapper(PLAYER_XML);

export default class SpotifyDemo extends Extension {

    enable() {
        this._length = 0;
        this._trackId = null;
        this._trackUrl = null;
        this._artUrl = null;
        this._updatingVolume = false;
        this._savedVolume = 0.5;

        this._timerId = null;
        this._panelMarqueeId = null;
        this._menuMarqueeId = null;
        this._eqId = null;
        this._copyTimer = null;
        this._eqAmp = 0;
        this._eqTarget = 0;
        this._eqTime = 0;

        this._glass = false;
        this._blur = null;
        this._backdropFile = null;

        this._panelFullText = 'Spotify band hai';
        this._fullTitle = '-';

        this._panelChars = [];
        this._titleChars = [];

        this._panelMarquee = false;
        this._panelFrameChars = 18;

        this._cancellable = new Gio.Cancellable();

        this._button = new PanelMenu.Button(0.5, 'Spotify Demo', false);

        // Panel pill
        this._button.style =
            'background-color: transparent; border: none; padding: 0 2px;';

        const pillBase =
            `spacing: 8px;
            background-color: ${PANEL_BG};
            border: 1px solid rgba(30, 215, 96, 0.28);
            border-radius: 16px;
            padding: 3px 12px 3px 4px;`;

        const pillHover =
            `spacing: 8px;
            background-color: #1d2420;
            border: 1px solid rgba(30, 215, 96, 0.65);
            border-radius: 16px;
            padding: 3px 12px 3px 4px;`;

        const box = new St.BoxLayout({
            style: pillBase,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._button.connect('notify::hover', () => {
            box.style = this._button.hover ? pillHover : pillBase;
        });

        this._thumb = new St.Bin({
            y_align: Clutter.ActorAlign.CENTER,
            style: this._thumbStyle(null),
        });
        this._thumb.set_size(22, 22);
        this._thumb.set_child(new St.Icon({
            icon_name: 'audio-x-generic-symbolic',
            icon_size: 12,
            style: `color: ${GREEN_DARK};`,
        }));

        this._label = new St.Label({
            text: 'Spotify band hai',
            y_align: Clutter.ActorAlign.CENTER,
            style: `max-width: 300px; color: ${TEXT_MAIN};`,
        });
        this._label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;

        this._eqBox = new St.BoxLayout({
            style: 'spacing: 3px;',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._eqBox.set_height(EQ_MAX);
        this._eqBars = [];
        for (let i = 0; i < EQ_WAVES.length; i++) {
            const bar = new St.Widget({
                y_align: Clutter.ActorAlign.END,
                style: `background-color: ${GREEN};
                    border-radius: 1px;
                    width: 3px;`,
            });
            bar.set_height(EQ_MIN);
            this._eqBox.add_child(bar);
            this._eqBars.push(bar);
        }

        box.add_child(this._thumb);
        box.add_child(this._label);
        box.add_child(this._eqBox);
        this._button.add_child(box);

        this._buildMenu();

        Main.panel.addToStatusArea(this.uuid, this._button, 1, 'center');
        this._button.hide();

        this._watchId = Gio.bus_watch_name(
            Gio.BusType.SESSION,
            BUS_NAME,
            Gio.BusNameWatcherFlags.NONE,
            () => this._onAppeared(),
            () => this._onVanished()
        );
    }

    _thumbStyle(fileUri) {
        const base =
            `border-radius: 11px;
            width: 22px;
            height: 22px;`;

        if (fileUri) {
            return `${base}
                background-image: url("${fileUri}");
                background-size: 22px 22px;`;
        }
        return `${base} background-color: ${GREEN};`;
    }

    _artFallback(url) {
        if (!this._button || url !== this._artUrl)
            return;

        this._art.style = this._artStyle(null);
        this._art.set_child(this._placeholderIcon());
        this._thumb.style = this._thumbStyle(null);
        this._setBackdrop(null);
    }

    _artStyle(fileUri) {
        const base =
            `width: ${ART}px;
            height: ${ART}px;
            border-radius: 20px;
            box-shadow: 0 18px 40px rgba(0, 0, 0, 0.55),
                        0 0 40px rgba(30, 215, 96, 0.28);`;

        if (fileUri) {
            return `${base}
                background-image: url("${fileUri}");
                background-size: ${ART}px ${ART}px;`;
        }
        return `${base} background-color: ${ART_BG};`;
    }

    _buildMenu() {
        const menu = this._button.menu;

        // Solid dark card with a green glow border
        menu.box.style =
            `padding: 0;
            background-color: ${CARD_BG};
            border: 1px solid ${BORDER_GLOW};
            border-radius: 26px;`;

        const arrowStyle =
            `-arrow-background-color: ${CARD_BG};
            -arrow-border-color: ${BORDER_GLOW};
            -arrow-border-width: 1px;
            -arrow-border-radius: 26px;
            -arrow-box-shadow: 0 0 28px rgba(30, 215, 96, 0.22),
                               0 16px 40px rgba(0, 0, 0, 0.5);`;

        menu.actor.style = arrowStyle;
        if (menu._boxPointer && menu._boxPointer !== menu.actor)
            menu._boxPointer.style = arrowStyle;

        const item = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
        });
        item.style = 'padding: 0; border-radius: 26px;';

        const col = new St.BoxLayout({
            vertical: true,
            style: `spacing: 14px; width: ${W}px;`,
        });

        // Layers: blurred album backdrop, dark tint, then the content
        const stack = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true,
        });

        this._bg = new St.Widget({
            x_expand: true,
            y_expand: true,
            style: this._bgBase(),
        });

        const tint = new St.Widget({
            x_expand: true,
            y_expand: true,
            style: `background-gradient-direction: vertical;
                background-gradient-start: ${TINT_TOP};
                background-gradient-end: ${TINT_BOTTOM};
                border-radius: 26px;`,
        });

        const pad = new St.Bin({style: 'padding: 16px 20px;', child: col});

        stack.add_child(this._bg);
        stack.add_child(tint);
        stack.add_child(pad);
        item.add_child(stack);

        this._col = col;
        this._tryRealBlur();

        // Header: Now playing + Open Spotify
        const header = new St.BoxLayout({style: `width: ${W}px;`});

        const left = new St.BoxLayout({
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 8px;',
        });
        const dot = new St.Widget({
            y_align: Clutter.ActorAlign.CENTER,
            style: `background-color: ${GREEN}; border-radius: 3px;`,
        });
        dot.set_size(6, 6);
        left.add_child(dot);
        left.add_child(new St.Label({
            text: 'Now playing',
            y_align: Clutter.ActorAlign.CENTER,
            style: `color: ${TEXT_DIM}; font-size: 85%;`,
        }));
        header.add_child(left);

        header.add_child(this._makeButton(
            'view-fullscreen-symbolic',
            () => this._raise(),
            18,
            `background-color: ${GREEN}; border-radius: 18px; width: 36px; height: 36px;`,
            `color: ${GREEN_DARK};`
        ));
        col.add_child(header);

        // Album art (centered)
        this._art = new St.Bin({
            x_align: Clutter.ActorAlign.CENTER,
            style: this._artStyle(null),
        });
        this._art.set_child(this._placeholderIcon());
        col.add_child(this._art);

        // Title + artist (centered)
        const textCol = new St.BoxLayout({
            vertical: true,
            style: 'spacing: 4px;',
        });

        this._titleLabel = new St.Label({
            text: '-',
            style: `color: ${TEXT_MAIN};
                font-weight: bold;
                font-size: 150%;
                text-align: center;
                width: ${W}px;`,
        });
        this._titleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        this._artistLabel = new St.Label({
            text: '-',
            style: `color: ${TEXT_DIM};
                text-align: center;
                width: ${W}px;`,
        });
        this._artistLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        textCol.add_child(this._titleLabel);
        textCol.add_child(this._artistLabel);
        col.add_child(textCol);

        // Progress bar (track + fill + knob)
        const bar = new St.BoxLayout({
            vertical: true,
            style: 'spacing: 5px;',
        });

        const hit = new St.Widget({
            reactive: true,
            layout_manager: new Clutter.FixedLayout(),
        });
        hit.set_size(W, 18);

        const track = new St.Widget({
            style: `background-color: ${TRACK_BG}; border-radius: 2px;`,
        });
        track.set_size(W, 4);
        track.set_position(0, 7);

        this._fill = new St.Widget({
            style: `background-color: ${GREEN}; border-radius: 2px;`,
        });
        this._fill.set_size(0, 4);
        this._fill.set_position(0, 7);

        this._knob = new St.Widget({
            style: `background-color: #ffffff; border-radius: ${KNOB / 2}px;`,
        });
        this._knob.set_size(KNOB, KNOB);
        this._knob.set_position(0, 2);

        hit.add_child(track);
        hit.add_child(this._fill);
        hit.add_child(this._knob);

        hit.connect('button-press-event', (actor, event) => {
            const [x] = event.get_coords();
            const [actorX] = actor.get_transformed_position();
            this._seek((x - actorX) / W);
            return Clutter.EVENT_STOP;
        });

        const times = new St.BoxLayout({style: `width: ${W}px;`});
        this._timeCur = new St.Label({
            text: '0:00',
            x_expand: true,
            style: `color: ${TEXT_DIM}; font-size: 85%;`,
        });
        this._timeTot = new St.Label({
            text: '0:00',
            x_align: Clutter.ActorAlign.END,
            style: `color: ${TEXT_DIM}; font-size: 85%;`,
        });
        times.add_child(this._timeCur);
        times.add_child(this._timeTot);

        bar.add_child(hit);
        bar.add_child(times);
        col.add_child(bar);

        // Playback controls
        const row = new St.BoxLayout({
            x_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 14px;',
        });

        const smallStyle =
            `background-color: rgba(255, 255, 255, 0.06);
            border-radius: 21px; width: 42px; height: 42px;`;

        const sideStyle =
            `background-color: rgba(255, 255, 255, 0.1);
            border: 1px solid rgba(255, 255, 255, 0.12);
            border-radius: 25px; width: 48px; height: 48px;`;

        const playStyle =
            `background-color: ${GREEN};
            border-radius: 34px;
            width: 68px;
            height: 68px;`;

        const shuffleBtn = this._makeButton(
            'media-playlist-shuffle-symbolic',
            () => this._toggleShuffle(),
            20, smallStyle, `color: ${OFF};`
        );
        this._shuffleIcon = shuffleBtn.child;
        row.add_child(shuffleBtn);

        row.add_child(this._makeButton(
            'media-skip-backward-symbolic',
            () => this._proxy?.PreviousRemote(),
            24, sideStyle, `color: ${TEXT_MAIN};`
        ));

        const playBtn = this._makeButton(
            'media-playback-start-symbolic',
            () => this._proxy?.PlayPauseRemote(),
            30, playStyle, `color: ${GREEN_DARK};`
        );
        this._playIcon = playBtn.child;
        row.add_child(playBtn);

        row.add_child(this._makeButton(
            'media-skip-forward-symbolic',
            () => this._proxy?.NextRemote(),
            24, sideStyle, `color: ${TEXT_MAIN};`
        ));

        const repeatBtn = this._makeButton(
            'media-playlist-repeat-symbolic',
            () => this._cycleRepeat(),
            20, smallStyle, `color: ${OFF};`
        );
        this._repeatIcon = repeatBtn.child;
        row.add_child(repeatBtn);
        col.add_child(row);

        // Volume
        const volRow = new St.BoxLayout({style: `spacing: 12px; width: ${W}px;`});

        this._volIcon = new St.Icon({
            icon_name: 'audio-volume-medium-symbolic',
            icon_size: 18,
            y_align: Clutter.ActorAlign.CENTER,
            style: `color: ${TEXT_DIM};`,
        });
        volRow.add_child(this._volIcon);

        this._volSlider = new Slider(0.5);
        this._volSlider.x_expand = true;
        this._volSlider.y_align = Clutter.ActorAlign.CENTER;
        this._volSlider.style =
            `-slider-height: 4px;
            -slider-handle-radius: 7px;
            -slider-background-color: ${TRACK_BG};
            -slider-active-background-color: ${GREEN};
            -barlevel-height: 4px;
            -barlevel-background-color: ${TRACK_BG};
            -barlevel-active-background-color: ${GREEN};
            color: #ffffff;`;

        this._volSlider.connect('notify::value', () => {
            this._updateVolumeUi(this._volSlider.value);

            if (this._updatingVolume || !this._proxy)
                return;

            this._proxy.Volume = this._volSlider.value;
        });
        volRow.add_child(this._volSlider);

        this._volPercent = new St.Label({
            text: '50%',
            y_align: Clutter.ActorAlign.CENTER,
            style: `color: ${TEXT_DIM}; font-size: 90%; width: 38px; text-align: right;`,
        });
        volRow.add_child(this._volPercent);
        col.add_child(volRow);

        // Bottom actions: Open Spotify | Copy link | Mute
        const actions = new St.BoxLayout({
            style: `background-color: rgba(255, 255, 255, 0.05);
                border: 1px solid rgba(255, 255, 255, 0.08);
                border-radius: 18px;
                width: ${W}px;`,
        });

        const open = this._makeAction(
            'view-fullscreen-symbolic', 'Open Spotify', () => this._raise());
        const copy = this._makeAction(
            'edit-copy-symbolic', 'Copy link', () => this._copyLink());
        const mute = this._makeAction(
            'audio-volume-muted-symbolic', 'Mute', () => this._toggleMute());

        this._copyLabel = copy.label;
        this._muteIcon = mute.icon;
        this._muteLabel = mute.label;

        const divider = () => new St.Widget({
            style: 'background-color: rgba(255, 255, 255, 0.1); width: 1px; margin: 10px 0px;',
        });

        actions.add_child(open.btn);
        actions.add_child(divider());
        actions.add_child(copy.btn);
        actions.add_child(divider());
        actions.add_child(mute.btn);
        col.add_child(actions);

        menu.addMenuItem(item);

        // Menu lifecycle
        menu.connect('open-state-changed', (_menu, open_) => {
            if (open_) {
                this._setBackdrop(this._backdropFile);
                this._startTimer();
                this._startMenuMarquee();
            } else {
                this._stopTimer();
                this._stopMenuMarquee();
                this._titleLabel.set_text(this._fullTitle ?? '-');
            }
        });
    }

    _placeholderIcon() {
        return new St.Icon({
            icon_name: 'audio-x-generic-symbolic',
            icon_size: 72,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style: `color: ${OFF};`,
        });
    }

    _updateVolumeUi(value) {
        if (!this._volIcon)
            return;

        let name;
        if (value <= 0.001)
            name = 'audio-volume-muted-symbolic';
        else if (value < 0.34)
            name = 'audio-volume-low-symbolic';
        else if (value < 0.67)
            name = 'audio-volume-medium-symbolic';
        else
            name = 'audio-volume-high-symbolic';

        this._volIcon.icon_name = name;
        this._volPercent?.set_text(`${Math.round(value * 100)}%`);
        this._muteLabel?.set_text(value <= 0.001 ? 'Unmute' : 'Mute');
    }

    // ---- blurred album backdrop ----
    _bgBase() {
        return this._glass
            ? 'background-color: rgba(18, 21, 19, 0.45); border-radius: 26px;'
            : `background-color: ${CARD_BG}; border-radius: 26px;`;
    }

    _tryRealBlur() {
        if (!REAL_BLUR)
            return;

        try {
            this._blur = new Shell.BlurEffect({
                sigma: 28,
                brightness: 0.85,
                mode: Shell.BlurMode.BACKGROUND,
            });
            this._bg.add_effect(this._blur);
            this._glass = true;

            const menu = this._button.menu;
            const clear =
                `-arrow-background-color: rgba(18, 21, 19, 0.01);
                -arrow-border-color: ${BORDER_GLOW};
                -arrow-border-width: 1px;
                -arrow-border-radius: 26px;`;

            menu.actor.style = clear;
            if (menu._boxPointer && menu._boxPointer !== menu.actor)
                menu._boxPointer.style = clear;
            menu.box.style =
                'padding: 0; background-color: transparent; border-radius: 26px;';
            this._bg.style = this._bgBase();
        } catch (e) {
            this._blur = null;
            this._glass = false;
            console.error(`spotify-demo: real blur failed: ${e.message}`);
        }
    }

    _makeBlurFile(file) {
        const out = Gio.File.new_for_path(`${file.get_path()}-blur.png`);
        if (out.query_exists(null))
            return out;

        const pixbuf = GdkPixbuf.Pixbuf.new_from_file_at_scale(
            file.get_path(), 16, 16, false);
        pixbuf.savev(out.get_path(), 'png', [], []);
        return out;
    }

    _setBackdrop(file) {
        if (!this._bg)
            return;

        this._backdropFile = file;

        if (!file) {
            this._bg.style = this._bgBase();
            return;
        }

        const [, natural] = this._col.get_preferred_height(W);
        const width = W + 40;
        const height = Math.ceil(natural) + 40;

        this._bg.style =
            `${this._bgBase()}
            background-image: url("${file.get_uri()}");
            background-size: ${width}px ${height}px;`;
    }

    // ---- buttons ----
    _scaleButton(btn, value) {
        btn.ease({
            scale_x: value,
            scale_y: value,
            duration: 120,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    _makeButton(iconName, callback, iconSize, style, iconStyle = '') {
        const icon = new St.Icon({
            icon_name: iconName,
            icon_size: iconSize,
            style: iconStyle,
        });

        const btn = new St.Button({
            child: icon,
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            style,
        });

        btn.set_pivot_point(0.5, 0.5);
        btn.connect('clicked', callback);

        let hoverStyle;
        if (style.includes(GREEN))
            hoverStyle = style.replace(GREEN, GREEN_HOVER);
        else
            hoverStyle = `${style} background-color: rgba(255, 255, 255, 0.2);`;

        btn.connect('notify::hover', () => {
            btn.style = btn.hover ? hoverStyle : style;
            this._scaleButton(btn, btn.hover ? 1.08 : 1.0);
        });

        btn.connect('notify::pressed', () => {
            this._scaleButton(
                btn,
                btn.pressed ? 0.92 : (btn.hover ? 1.08 : 1.0)
            );
        });

        return btn;
    }

    _makeAction(iconName, text, callback) {
        const content = new St.BoxLayout({
            vertical: true,
            x_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 4px; padding: 8px 4px;',
        });

        const icon = new St.Icon({
            icon_name: iconName,
            icon_size: 20,
            x_align: Clutter.ActorAlign.CENTER,
            style: `color: ${TEXT_MAIN};`,
        });

        const label = new St.Label({
            text,
            x_align: Clutter.ActorAlign.CENTER,
            style: `color: ${TEXT_MAIN}; font-size: 85%;`,
        });

        content.add_child(icon);
        content.add_child(label);

        const base = 'border-radius: 16px;';
        const btn = new St.Button({
            child: content,
            can_focus: true,
            x_expand: true,
            style: base,
        });

        btn.connect('clicked', callback);
        btn.connect('notify::hover', () => {
            btn.style = btn.hover
                ? `${base} background-color: rgba(255, 255, 255, 0.08);`
                : base;
        });

        return {btn, icon, label};
    }

    // ---- actions ----
    _toggleShuffle() {
        if (!this._proxy)
            return;
        this._proxy.Shuffle = !this._proxy.Shuffle;
    }

    _cycleRepeat() {
        if (!this._proxy)
            return;

        const next = {None: 'Playlist', Playlist: 'Track', Track: 'None'};
        this._proxy.LoopStatus = next[this._proxy.LoopStatus] ?? 'None';
    }

    _raise() {
        Gio.DBus.session.call(
            BUS_NAME,
            '/org/mpris/MediaPlayer2',
            'org.mpris.MediaPlayer2',
            'Raise',
            null,
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch (e) {
                    console.error(`spotify-demo: raise failed: ${e.message}`);
                }
            }
        );
        this._button?.menu.close();
    }

    _copyLink() {
        if (!this._trackUrl)
            return;

        St.Clipboard.get_default().set_text(
            St.ClipboardType.CLIPBOARD,
            this._trackUrl
        );

        this._copyLabel?.set_text('Copied!');

        if (this._copyTimer)
            GLib.Source.remove(this._copyTimer);

        this._copyTimer = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            1500,
            () => {
                this._copyTimer = null;
                this._copyLabel?.set_text('Copy link');
                return GLib.SOURCE_REMOVE;
            }
        );
    }

    _toggleMute() {
        if (!this._proxy || typeof this._proxy.Volume !== 'number')
            return;

        if (this._proxy.Volume > 0.001) {
            this._savedVolume = this._proxy.Volume;
            this._proxy.Volume = 0;
        } else {
            this._proxy.Volume = this._savedVolume > 0.001
                ? this._savedVolume
                : 0.5;
        }
    }

    // ---- unicode-safe text splitting ----
    _splitGraphemes(text) {
        if (typeof Intl !== 'undefined' && Intl.Segmenter) {
            const segmenter = new Intl.Segmenter(
                undefined,
                {granularity: 'grapheme'}
            );
            return Array.from(
                segmenter.segment(text),
                part => part.segment
            );
        }
        return Array.from(text);
    }

    _makeMarqueeFrame(chars, position, width) {
        const loop = [...chars, ' ', ' ', ' ', '•', ' ', ' ', ' '];
        const start = position % loop.length;
        const doubled = loop.concat(loop);
        return doubled.slice(start, start + width).join('');
    }

    // ---- top panel marquee ----
    _startPanelMarquee() {
        this._stopPanelMarquee();

        if (!this._panelMarquee)
            return;

        this._panelMarqueePos = -MARQUEE_HOLD_TICKS;

        this._panelMarqueeId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            MARQUEE_INTERVAL,
            () => {
                if (!this._label)
                    return GLib.SOURCE_REMOVE;

                if (this._panelMarqueePos < 0) {
                    this._panelMarqueePos++;
                    return GLib.SOURCE_CONTINUE;
                }

                const loopLength = this._panelChars.length + 7;

                if (this._panelMarqueePos >= loopLength) {
                    this._panelMarqueePos = -MARQUEE_HOLD_TICKS;
                    this._label.set_text(this._firstPanelFrame());
                    return GLib.SOURCE_CONTINUE;
                }

                this._label.set_text(
                    this._makeMarqueeFrame(
                        this._panelChars,
                        this._panelMarqueePos,
                        this._panelFrameChars
                    )
                );

                this._panelMarqueePos++;
                return GLib.SOURCE_CONTINUE;
            }
        );
    }

    _stopPanelMarquee() {
        if (this._panelMarqueeId) {
            GLib.Source.remove(this._panelMarqueeId);
            this._panelMarqueeId = null;
        }
    }

    // ---- dropdown title marquee ----
    _startMenuMarquee() {
        this._stopMenuMarquee();

        if (this._titleChars.length <= MARQUEE_MENU_CHARS)
            return;

        this._menuMarqueePos = -MARQUEE_HOLD_TICKS;

        this._menuMarqueeId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            MARQUEE_INTERVAL,
            () => {
                if (!this._titleLabel || !this._button?.menu?.isOpen)
                    return GLib.SOURCE_REMOVE;

                if (this._menuMarqueePos < 0) {
                    this._menuMarqueePos++;
                    return GLib.SOURCE_CONTINUE;
                }

                const loopLength = this._titleChars.length + 7;

                if (this._menuMarqueePos >= loopLength) {
                    this._menuMarqueePos = -MARQUEE_HOLD_TICKS;
                    this._titleLabel.set_text(this._fullTitle);
                    return GLib.SOURCE_CONTINUE;
                }

                this._titleLabel.set_text(
                    this._makeMarqueeFrame(
                        this._titleChars,
                        this._menuMarqueePos,
                        MARQUEE_MENU_CHARS
                    )
                );

                this._menuMarqueePos++;
                return GLib.SOURCE_CONTINUE;
            }
        );
    }

    _stopMenuMarquee() {
        if (this._menuMarqueeId) {
            GLib.Source.remove(this._menuMarqueeId);
            this._menuMarqueeId = null;
        }
    }

    _panelFrameWidth(chars) {
        let max = 0;
        const frames = this._panelChars.length + 7;

        for (let i = 0; i < frames; i++) {
            this._label.set_text(
                this._makeMarqueeFrame(this._panelChars, i, chars)
            );
            const [, natural] = this._label.get_preferred_width(-1);
            max = Math.max(max, natural);
        }

        return Math.ceil(max);
    }

    _firstPanelFrame() {
        return this._makeMarqueeFrame(
            this._panelChars,
            0,
            this._panelFrameChars
        );
    }

    _setTrackText(title, panelText) {
        this._fullTitle = title;
        this._panelFullText = panelText;

        this._titleChars = this._splitGraphemes(title);
        this._panelChars = this._splitGraphemes(panelText);

        this._titleLabel.set_text(title);
        this._label.set_text(panelText);

        this._label.style = `color: ${TEXT_MAIN};`;
        this._panelMarquee = false;

        const [, fullWidth] = this._label.get_preferred_width(-1);

        if (fullWidth > PANEL_MAX_WIDTH) {
            let chars = Math.max(
                6,
                Math.floor(
                    this._panelChars.length * PANEL_MAX_WIDTH / fullWidth
                )
            );

            let width = this._panelFrameWidth(chars);

            while (width > PANEL_MAX_WIDTH && chars > 6) {
                chars--;
                width = this._panelFrameWidth(chars);
            }

            this._panelFrameChars = chars;
            this._panelMarquee = true;

            this._label.style =
                `width: ${width + 6}px; color: ${TEXT_MAIN};`;
            this._label.set_text(this._firstPanelFrame());
        }

        this._startPanelMarquee();

        if (this._button.menu.isOpen)
            this._startMenuMarquee();
        else
            this._stopMenuMarquee();
    }

    // ---- equalizer ----
    _setEqualizer(playing) {
        this._eqTarget = playing ? 1 : 0;

        if (this._eqId)
            return;

        this._eqId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            EQ_INTERVAL,
            () => this._eqTick()
        );
    }

    _eqTick() {
        if (!this._eqBars) {
            this._eqId = null;
            return GLib.SOURCE_REMOVE;
        }

        // amplitude dheere-dheere target ki taraf jaati hai (fade in/out)
        if (this._eqAmp < this._eqTarget)
            this._eqAmp = Math.min(this._eqTarget, this._eqAmp + 0.12);
        else if (this._eqAmp > this._eqTarget)
            this._eqAmp = Math.max(this._eqTarget, this._eqAmp - 0.06);

        this._eqTime += EQ_INTERVAL / 1000;

        this._eqBars.forEach((bar, i) => {
            const {speed, phase} = EQ_WAVES[i];
            const wave = 0.5 + 0.5 * Math.sin(this._eqTime * speed + phase);
            const height = EQ_MIN + (EQ_MAX - EQ_MIN) * wave * this._eqAmp;
            bar.set_height(Math.round(height));
        });

        // pause ke baad bars baith gayi to timer band
        if (this._eqTarget === 0 && this._eqAmp === 0) {
            this._eqId = null;
            return GLib.SOURCE_REMOVE;
        }

        return GLib.SOURCE_CONTINUE;
    }

    _stopEqualizer() {
        if (this._eqId) {
            GLib.Source.remove(this._eqId);
            this._eqId = null;
        }

        this._eqAmp = 0;
        this._eqTarget = 0;
        this._eqBars?.forEach(bar => bar.set_height(EQ_MIN));
    }

    // ---- progress timer ----
    _startTimer() {
        if (this._timerId)
            return;

        this._tick();

        this._timerId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            500,
            () => {
                this._tick();
                return GLib.SOURCE_CONTINUE;
            }
        );
    }

    _stopTimer() {
        if (this._timerId) {
            GLib.Source.remove(this._timerId);
            this._timerId = null;
        }
    }

    _tick() {
        if (!this._proxy)
            return;

        Gio.DBus.session.call(
            BUS_NAME,
            '/org/mpris/MediaPlayer2',
            'org.freedesktop.DBus.Properties',
            'Get',
            new GLib.Variant(
                '(ss)',
                ['org.mpris.MediaPlayer2.Player', 'Position']
            ),
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            (conn, res) => {
                try {
                    const reply = conn.call_finish(res);
                    const position = reply.deepUnpack()[0].deepUnpack();
                    this._showProgress(position);
                } catch (e) {
                    // Spotify closed or position unavailable.
                }
            }
        );
    }

    _showProgress(position) {
        if (!this._button || !this._fill)
            return;

        const ratio = this._length > 0
            ? Math.max(0, Math.min(position / this._length, 1))
            : 0;

        const width = Math.round(W * ratio);

        this._fill.set_width(width);
        this._knob.set_position(
            Math.max(0, Math.min(width - KNOB / 2, W - KNOB)),
            2
        );

        this._timeCur.set_text(this._format(position));
        this._timeTot.set_text(this._format(this._length));
    }

    _format(microseconds) {
        const total = Math.floor(microseconds / 1000000);
        const seconds = String(total % 60).padStart(2, '0');
        return `${Math.floor(total / 60)}:${seconds}`;
    }

    _seek(ratio) {
        if (!this._proxy || !this._trackId || !this._length)
            return;

        const clamped = Math.max(0, Math.min(ratio, 1));
        const position = Math.round(clamped * this._length);

        this._proxy.SetPositionRemote(this._trackId, position);
        this._showProgress(position);
    }

    // ---- album art ----
    _updateArt(url) {
        if (url === this._artUrl)
            return;

        this._artUrl = url;

        if (!url) {
            this._art.style = this._artStyle(null);
            this._art.set_child(this._placeholderIcon());
            this._thumb.style = this._thumbStyle(null);
            this._setBackdrop(null);
            return;
        }

        const dir = GLib.build_filenamev([
            GLib.get_user_cache_dir(),
            'spotify-demo-art',
        ]);
        GLib.mkdir_with_parents(dir, 0o755);

        const name = GLib.compute_checksum_for_string(
            GLib.ChecksumType.MD5,
            url,
            -1
        );

        const file = Gio.File.new_for_path(
            GLib.build_filenamev([dir, name])
        );

        if (file.query_exists(null)) {
            this._showArt(file, url);
            return;
        }

        if (!this._session)
            this._session = new Soup.Session();

        const message = Soup.Message.new('GET', url);
        if (!message)
            return;

        this._session.send_and_read_async(
            message,
            GLib.PRIORITY_DEFAULT,
            this._cancellable,
            (session, res) => {
                try {
                    const bytes = session.send_and_read_finish(res);

                    if (message.get_status() !== Soup.Status.OK)
                        throw new Error(`HTTP ${message.get_status()}`);

                    file.replace_contents(
                        bytes.get_data(),
                        null,
                        false,
                        Gio.FileCreateFlags.NONE,
                        null
                    );

                    this._showArt(file, url);
                } catch (e) {
                    if (!e.matches?.(
                        Gio.IOErrorEnum,
                        Gio.IOErrorEnum.CANCELLED
                    )) {
                        console.error(
                            `spotify-demo: art download failed: ${e.message}`
                        );
                        this._artFallback(url);
                    }
                }
            }
        );
    }

    _showArt(file, url) {
        if (!this._button || url !== this._artUrl)
            return;

        this._art.set_child(null);
        this._art.style = this._artStyle(file.get_uri());

        this._thumb.set_child(null);
        this._thumb.style = this._thumbStyle(file.get_uri());

        try {
            this._setBackdrop(this._makeBlurFile(file));
        } catch (e) {
            console.error(`spotify-demo: backdrop failed: ${e.message}`);
        }
    }

    // ---- D-Bus proxy ----
    _onAppeared() {
        new PlayerProxy(
            Gio.DBus.session,
            BUS_NAME,
            '/org/mpris/MediaPlayer2',
            (proxy, error) => {
                if (error) {
                    console.error(error);
                    return;
                }

                if (!this._button)
                    return;

                this._proxy = proxy;

                this._propsId = proxy.connect(
                    'g-properties-changed',
                    () => this._update()
                );

                this._update();
            }
        );
    }

    _onVanished() {
        this._clearProxy();

        this._stopTimer();
        this._stopPanelMarquee();
        this._stopMenuMarquee();
        this._stopEqualizer();

        this._button.menu.close();
        this._button.hide();

        this._length = 0;
        this._trackId = null;
        this._trackUrl = null;

        this._fullTitle = '-';
        this._panelFullText = 'Spotify band hai';

        this._titleChars = [];
        this._panelChars = [];

        this._label.set_text(this._panelFullText);
        this._titleLabel.set_text('-');
        this._artistLabel.set_text('-');

        this._fill.set_width(0);
        this._knob.set_position(0, 2);
        this._timeCur.set_text('0:00');
        this._timeTot.set_text('0:00');

        this._playIcon.icon_name = 'media-playback-start-symbolic';

        this._updateArt(null);
    }

    _clearProxy() {
        if (this._proxy && this._propsId)
            this._proxy.disconnect(this._propsId);

        this._proxy = null;
        this._propsId = null;
    }

    // ---- update UI ----
    _update() {
        const proxy = this._proxy;
        const meta = proxy?.Metadata;

        if (!meta)
            return;

        const title = meta['xesam:title']?.deepUnpack() ?? '';
        const artist = meta['xesam:artist']?.deepUnpack()?.[0] ?? '';
        const album = meta['xesam:album']?.deepUnpack() ?? '';

        this._length = meta['mpris:length']?.deepUnpack() ?? 0;
        this._trackId = meta['mpris:trackid']?.deepUnpack() ?? null;
        this._trackUrl = meta['xesam:url']?.deepUnpack() ?? null;

        const panelText = album
            ? `${title} - ${artist} · ${album}`
            : `${title} - ${artist}`;

        if (title)
            this._button?.show();

        if (title !== this._fullTitle ||
            panelText !== this._panelFullText) {
            this._setTrackText(title, panelText);
        }

        this._artistLabel.set_text(
            album ? `${artist} · ${album}` : artist
        );

        this._updateArt(meta['mpris:artUrl']?.deepUnpack() ?? null);

        // Play / Pause
        const playing = proxy.PlaybackStatus === 'Playing';

        this._playIcon.icon_name = playing
            ? 'media-playback-pause-symbolic'
            : 'media-playback-start-symbolic';

        this._setEqualizer(playing);

        // Shuffle
        this._shuffleIcon.style =
            `color: ${proxy.Shuffle ? GREEN : OFF};`;

        // Repeat
        const loop = proxy.LoopStatus ?? 'None';

        this._repeatIcon.icon_name = loop === 'Track'
            ? 'media-playlist-repeat-song-symbolic'
            : 'media-playlist-repeat-symbolic';

        this._repeatIcon.style =
            `color: ${loop === 'None' ? OFF : GREEN};`;

        // Volume
        if (typeof proxy.Volume === 'number') {
            this._updatingVolume = true;
            this._volSlider.value = proxy.Volume;
            this._updatingVolume = false;
            this._updateVolumeUi(proxy.Volume);
        }
    }

    // ---- disable and cleanup ----
    disable() {
        this._stopTimer();
        this._stopPanelMarquee();
        this._stopMenuMarquee();
        this._stopEqualizer();

        if (this._copyTimer) {
            GLib.Source.remove(this._copyTimer);
            this._copyTimer = null;
        }

        this._cancellable?.cancel();
        this._cancellable = null;

        this._session?.abort();
        this._session = null;

        if (this._watchId)
            Gio.bus_unwatch_name(this._watchId);

        this._watchId = null;

        this._clearProxy();

        this._button?.destroy();
        this._button = null;

        this._label = null;
        this._thumb = null;
        this._art = null;
        this._titleLabel = null;
        this._artistLabel = null;

        this._fill = null;
        this._knob = null;
        this._timeCur = null;
        this._timeTot = null;

        this._playIcon = null;
        this._shuffleIcon = null;
        this._repeatIcon = null;
        this._volIcon = null;
        this._volPercent = null;
        this._volSlider = null;

        this._copyLabel = null;
        this._muteIcon = null;
        this._muteLabel = null;

        this._eqBars = null;
        this._eqBox = null;

        this._bg = null;
        this._col = null;
        this._backdropFile = null;
        this._blur = null;
    }
}
