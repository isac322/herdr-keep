//! Terminal engine: attach bytes → `alacritty_terminal` grid → styled runs for the UI.

use std::ops::Range;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use alacritty_terminal::event::{Event, EventListener};
use alacritty_terminal::grid::{Dimensions, Scroll};
use alacritty_terminal::index::{Column, Line, Point, Side};
use alacritty_terminal::selection::{Selection, SelectionType};
use alacritty_terminal::term::cell::{Cell, Flags};
use alacritty_terminal::term::{Config, Term, TermMode};
use alacritty_terminal::vte::ansi::{Color, NamedColor, Processor, Rgb};
use regex::Regex;
use tokio::sync::mpsc;

use crate::hc::{self, Hc, StreamMsg};
use crate::model::Json;

const HISTORY: usize = 5000;
/// Far beyond any real terminal; the grid is allocated from sizes the server sends.
const MAX_COLS: u16 = 1000;
const MAX_ROWS: u16 = 500;
/// Each run carries its own copy of the URI.
const MAX_URI: usize = 4096;

#[derive(uniffi::Record, Clone)]
pub struct TermTheme {
    /// ARGB colors.
    pub fg: u32,
    pub bg: u32,
    pub cursor: u32,
    /// The 16 ANSI colors.
    pub palette: Vec<u32>,
}

#[derive(uniffi::Record)]
pub struct TermRun {
    pub col: u16,
    /// Cells covered (a wide glyph covers 2).
    pub width: u16,
    pub text: String,
    pub fg: u32,
    pub bg: u32,
    /// 1 bold, 2 italic, 4 underline, 8 strikethrough, 16 wide, 32 hidden,
    /// 64 `uri` was set by the program (OSC 8), so the text may not show it.
    pub flags: u8,
    pub uri: Option<String>,
}

#[derive(uniffi::Record)]
pub struct TermSelection {
    /// Terminal-relative rows: negative rows are in scrollback.
    pub start_row: i32,
    pub start_col: u16,
    pub end_row: i32,
    pub end_col: u16,
}

#[derive(uniffi::Record)]
pub struct TermLine {
    pub runs: Vec<TermRun>,
    pub wrapped: bool,
}

#[derive(uniffi::Record)]
pub struct TermFrame {
    pub cols: u16,
    pub rows: u16,
    pub lines: Vec<TermLine>,
    /// Cursor row on screen, -1 when hidden or scrolled away.
    pub cursor_row: i32,
    pub cursor_col: u16,
    /// Lines scrolled back from the bottom (0 = live).
    pub display_offset: u32,
    pub history_size: u32,
    pub alt_screen: bool,
    pub bracketed_paste: bool,
    pub mouse_mode: bool,
    pub selection: Option<TermSelection>,
}

#[derive(uniffi::Enum, Clone, Copy, Debug)]
pub enum TermKey {
    Enter,
    Tab,
    Backspace,
    Escape,
    Up,
    Down,
    Left,
    Right,
    Home,
    End,
    PageUp,
    PageDown,
    Delete,
    Insert,
}

#[uniffi::export(with_foreign)]
pub trait TerminalListener: Send + Sync {
    /// New content is ready; call `snapshot()` on the UI's next frame.
    fn on_frame(&self);
    fn on_title(&self, title: String);
    fn on_bell(&self);
    /// The stream ended.
    fn on_closed(&self, end: TerminalEnd);
}

/// Why a terminal's stream ended.
#[derive(uniffi::Enum, Clone, Debug, PartialEq, Eq)]
pub enum TerminalEnd {
    /// The program is gone; `reason` is exited, killed or finished.
    Program {
        reason: String,
        exit_code: Option<i64>,
    },
    /// Only the stream is gone: attach again.
    Detached,
}

impl TerminalEnd {
    /// herdr-core's reason, e.g. `{"reason":"exited","exit_code":0}`.
    fn parse(text: &str) -> Self {
        let v: serde_json::Value = serde_json::from_str(text).unwrap_or_default();
        match v.at("reason").as_str() {
            Some(reason @ ("exited" | "killed" | "finished")) => Self::Program {
                reason: reason.to_owned(),
                exit_code: v.int("exit_code"),
            },
            _ => Self::Detached,
        }
    }
}

#[derive(Clone, Copy)]
struct Size {
    cols: usize,
    rows: usize,
}

impl Size {
    fn new(cols: u16, rows: u16) -> Self {
        Size {
            cols: cols.clamp(2, MAX_COLS).into(),
            rows: rows.clamp(1, MAX_ROWS).into(),
        }
    }
}

impl Dimensions for Size {
    fn total_lines(&self) -> usize {
        self.rows
    }
    fn screen_lines(&self) -> usize {
        self.rows
    }
    fn columns(&self) -> usize {
        self.cols
    }
}

#[derive(Clone, Default)]
struct Proxy(Arc<Mutex<Vec<Event>>>);

impl EventListener for Proxy {
    fn send_event(&self, event: Event) {
        self.0.lock().unwrap().push(event);
    }
}

struct Engine {
    term: Term<Proxy>,
    parser: Processor,
    events: Proxy,
    theme: TermTheme,
}

impl Engine {
    fn new(cols: u16, rows: u16, theme: TermTheme) -> Self {
        let events = Proxy::default();
        let config = Config {
            scrolling_history: HISTORY,
            kitty_keyboard: true,
            ..Default::default()
        };
        let size = Size::new(cols, rows);
        Engine {
            term: Term::new(config, &size, events.clone()),
            parser: Processor::new(),
            events,
            theme,
        }
    }

    fn resize(&mut self, cols: u16, rows: u16) {
        self.term.resize(Size::new(cols, rows));
    }

    fn rgb(c: Rgb) -> u32 {
        0xff00_0000 | ((c.r as u32) << 16) | ((c.g as u32) << 8) | c.b as u32
    }

    fn indexed(&self, i: u8) -> u32 {
        if let Some(c) = self.term.colors()[i as usize] {
            return Self::rgb(c);
        }
        match i {
            0..=15 => self
                .theme
                .palette
                .get(i as usize)
                .copied()
                .unwrap_or(self.theme.fg),
            16..=231 => {
                let i = i - 16;
                let step = |v: u8| if v == 0 { 0 } else { 55 + v as u32 * 40 };
                0xff00_0000 | (step(i / 36) << 16) | (step((i / 6) % 6) << 8) | step(i % 6)
            }
            _ => {
                let v = 8 + (i as u32 - 232) * 10;
                0xff00_0000 | (v << 16) | (v << 8) | v
            }
        }
    }

    fn resolve(&self, c: Color, bold: bool, is_fg: bool) -> u32 {
        match c {
            Color::Spec(rgb) => Self::rgb(rgb),
            Color::Indexed(i) => {
                let i = if bold && is_fg && i < 8 { i + 8 } else { i };
                self.indexed(i)
            }
            Color::Named(n) => match n {
                NamedColor::Foreground
                | NamedColor::BrightForeground
                | NamedColor::DimForeground => self.term.colors()[NamedColor::Foreground as usize]
                    .map(Self::rgb)
                    .unwrap_or(self.theme.fg),
                NamedColor::Background => self.term.colors()[NamedColor::Background as usize]
                    .map(Self::rgb)
                    .unwrap_or(self.theme.bg),
                NamedColor::Cursor => self.theme.cursor,
                other => {
                    let idx = other as usize;
                    if idx < 16 {
                        let idx = if bold && is_fg && idx < 8 {
                            idx + 8
                        } else {
                            idx
                        };
                        self.indexed(idx as u8)
                    } else if (NamedColor::DimBlack as usize..=NamedColor::DimWhite as usize)
                        .contains(&idx)
                    {
                        dim(self.indexed((idx - NamedColor::DimBlack as usize) as u8))
                    } else {
                        self.theme.fg
                    }
                }
            },
        }
    }

    fn frame(&self) -> TermFrame {
        let grid = self.term.grid();
        let cols = grid.columns();
        let rows = grid.screen_lines();
        let offset = grid.display_offset();
        let mode = *self.term.mode();
        let first = -(offset as i32);
        let end = first + rows as i32;
        let oldest = -(grid.history_size() as i32);
        let wraps = |r| {
            grid[Line(r)][Column(cols - 1)]
                .flags
                .contains(Flags::WRAPLINE)
        };
        // A visible row can be in the middle of a link's wrapped logical line.
        let mut logical_start = first;
        while logical_start > oldest && wraps(logical_start - 1) {
            logical_start -= 1;
        }
        let mut lines = Vec::with_capacity(rows);
        let mut text = String::new();
        while logical_start < end {
            text.clear();
            let mut logical_end = logical_start;
            loop {
                for col in 0..cols {
                    let cell = &grid[Line(logical_end)][Column(col)];
                    if let Some(c) = plain_link_char(cell) {
                        text.push(c);
                        if let Some(extra) = cell.zerowidth() {
                            text.extend(extra);
                        }
                    } else if !is_spacer(cell) {
                        text.push(' ');
                    }
                }
                logical_end += 1;
                if logical_end == rows as i32 || !wraps(logical_end - 1) {
                    break;
                }
            }
            let mut links = plain_links(&text).peekable();
            let mut byte = 0;
            for r in logical_start..first.max(logical_end.min(end)) {
                let row = &grid[Line(r)];
                if r < first {
                    if links.peek().is_some() {
                        byte += (0..cols)
                            .map(|col| link_text_len(&row[Column(col)]))
                            .sum::<usize>();
                    }
                    continue;
                }
                lines.push(self.render_row(row, cols, &mut byte, &mut links));
            }
            logical_start = logical_end;
        }
        let cursor = grid.cursor.point;
        let show = mode.contains(TermMode::SHOW_CURSOR) && offset == 0;
        TermFrame {
            cols: cols as u16,
            rows: rows as u16,
            lines,
            cursor_row: if show { cursor.line.0 } else { -1 },
            cursor_col: cursor.column.0 as u16,
            display_offset: offset as u32,
            history_size: grid.history_size() as u32,
            alt_screen: mode.contains(TermMode::ALT_SCREEN),
            bracketed_paste: mode.contains(TermMode::BRACKETED_PASTE),
            mouse_mode: mode.intersects(TermMode::MOUSE_MODE),
            selection: self.selection(),
        }
    }

    fn render_row<'a>(
        &self,
        row: &alacritty_terminal::grid::Row<Cell>,
        cols: usize,
        byte: &mut usize,
        links: &mut std::iter::Peekable<impl Iterator<Item = (Range<usize>, &'a str)>>,
    ) -> TermLine {
        let mut runs: Vec<TermRun> = Vec::new();
        let mut col = 0;
        while col < cols {
            let cell = &row[Column(col)];
            if is_spacer(cell) {
                col += 1;
                continue;
            }
            let osc = cell.hyperlink();
            while links.peek().is_some_and(|(span, _)| span.end <= *byte) {
                links.next();
            }
            let uri = osc
                .as_ref()
                .map(|link| link.uri())
                .or_else(|| {
                    links
                        .peek()
                        .and_then(|(span, uri)| span.contains(byte).then_some(*uri))
                })
                .filter(|uri| uri.len() <= MAX_URI);
            if links.peek().is_some() {
                *byte += link_text_len(cell);
            }
            let bold = cell.flags.contains(Flags::BOLD);
            let mut fg = self.resolve(cell.fg, bold, true);
            let mut bg = self.resolve(cell.bg, false, false);
            if cell.flags.contains(Flags::INVERSE) {
                std::mem::swap(&mut fg, &mut bg);
            }
            if cell.flags.contains(Flags::DIM) {
                fg = dim(fg);
            }
            let hidden = cell.flags.contains(Flags::HIDDEN);
            if hidden {
                fg = bg;
            }
            let wide = cell.flags.contains(Flags::WIDE_CHAR);
            let mut flags = 0u8;
            if bold {
                flags |= 1;
            }
            if cell.flags.contains(Flags::ITALIC) {
                flags |= 2;
            }
            if cell.flags.intersects(Flags::ALL_UNDERLINES) {
                flags |= 4;
            }
            if cell.flags.contains(Flags::STRIKEOUT) {
                flags |= 8;
            }
            if wide {
                flags |= 16;
            }
            if hidden {
                flags |= 32;
            }
            if osc.is_some() && uri.is_some() {
                flags |= 64;
            }
            let c = if cell.c == '\0' { ' ' } else { cell.c };
            // OSC 8 and underline metadata also use CellExtra without adding a glyph.
            let simple = c.is_ascii() && !wide && cell.zerowidth().is_none_or(<[_]>::is_empty);
            if simple
                && let Some(last) = runs.last_mut()
                && last.fg == fg
                && last.bg == bg
                && last.flags == flags
                && last.uri.as_deref() == uri
                && last.text.is_ascii()
                && last.col as usize + last.width as usize == col
            {
                last.text.push(c);
                last.width += 1;
                col += 1;
                continue;
            }
            let mut text = String::new();
            text.push(c);
            if let Some(zw) = cell.zerowidth() {
                text.extend(zw.iter());
            }
            let width = if wide { 2 } else { 1 };
            runs.push(TermRun {
                col: col as u16,
                width,
                text,
                fg,
                bg,
                flags,
                uri: uri.map(str::to_owned),
            });
            col += width as usize;
        }
        // Blank runs on the default background draw nothing.
        let default_bg = self.resolve(Color::Named(NamedColor::Background), false, false);
        for r in runs.iter_mut() {
            if r.uri.is_none() && r.bg == default_bg && r.flags & (4 | 8) == 0 && r.text.is_ascii()
            {
                let trimmed = r.text.trim_end_matches(' ').len();
                r.width -= (r.text.len() - trimmed) as u16;
                r.text.truncate(trimmed);
            }
        }
        runs.retain(|r| {
            !r.text.is_empty()
                && !(r.uri.is_none()
                    && r.bg == default_bg
                    && r.flags & (4 | 8) == 0
                    && r.text.trim().is_empty())
        });
        TermLine {
            runs,
            wrapped: row[Column(cols - 1)].flags.contains(Flags::WRAPLINE),
        }
    }

    fn selection(&self) -> Option<TermSelection> {
        let range = self.term.selection.as_ref()?.to_range(&self.term)?;
        Some(TermSelection {
            start_row: range.start.line.0,
            start_col: range.start.column.0 as u16,
            end_row: range.end.line.0,
            end_col: range.end.column.0 as u16,
        })
    }

    fn point(&self, row: i32, col: u16) -> Point {
        let grid = self.term.grid();
        Point::new(
            Line(row.clamp(
                -(grid.history_size() as i32),
                grid.screen_lines() as i32 - 1,
            )),
            Column(usize::from(col).min(grid.columns() - 1)),
        )
    }

    fn select(&mut self, start_row: i32, start_col: u16, end_row: i32, end_col: u16) {
        let mut selection = Selection::new(
            SelectionType::Simple,
            self.point(start_row, start_col),
            Side::Left,
        );
        selection.update(self.point(end_row, end_col), Side::Right);
        self.term.selection = Some(selection);
    }
}

fn is_spacer(cell: &Cell) -> bool {
    cell.flags
        .intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER)
}

fn plain_link_char(cell: &Cell) -> Option<char> {
    (!is_spacer(cell)
        && !cell.flags.contains(Flags::HIDDEN)
        && cell.hyperlink().is_none()
        && cell.c != '\0')
        .then_some(cell.c)
}

fn link_text_len(cell: &Cell) -> usize {
    plain_link_char(cell).map_or(usize::from(!is_spacer(cell)), |c| {
        c.len_utf8()
            + cell
                .zerowidth()
                .into_iter()
                .flatten()
                .map(|c| c.len_utf8())
                .sum::<usize>()
    })
}

fn plain_links(text: &str) -> impl Iterator<Item = (Range<usize>, &str)> {
    static URL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)https?://[^\s<>"'`“”‘’]+"#).expect("valid HTTP URL pattern")
    });
    URL.find_iter(text).filter_map(|m| {
        // Do not make an embedded protocol or a local path clickable.
        if text[..m.start()]
            .chars()
            .next_back()
            .is_some_and(|c| c.is_alphanumeric() || matches!(c, '/' | '\\' | '_' | '@'))
        {
            return None;
        }
        let mut uri = m.as_str();
        let mut balance = [0i32; 3];
        for c in uri.bytes() {
            match c {
                b'(' => balance[0] += 1,
                b')' => balance[0] -= 1,
                b'[' => balance[1] += 1,
                b']' => balance[1] -= 1,
                b'{' => balance[2] += 1,
                b'}' => balance[2] -= 1,
                _ => {}
            }
        }
        while let Some(&last) = uri.as_bytes().last() {
            let bracket = match last {
                b')' => Some(0),
                b']' => Some(1),
                b'}' => Some(2),
                _ => None,
            };
            if let Some(i) = bracket.filter(|&i| balance[i] < 0) {
                balance[i] += 1;
            } else if !matches!(last, b'.' | b',' | b';' | b':' | b'!' | b'?') {
                break;
            }
            uri = &uri[..uri.len() - 1];
        }
        let (_, authority) = uri.split_once("://")?;
        if authority.is_empty() || authority.starts_with(['/', '?', '#']) {
            return None;
        }
        Some((m.start()..m.start() + uri.len(), uri))
    })
}

fn dim(c: u32) -> u32 {
    let ch = |s: u32| ((c >> s) & 0xff) * 2 / 3;
    0xff00_0000 | (ch(16) << 16) | (ch(8) << 8) | ch(0)
}

/// Encode a key press for the program's current keyboard modes.
pub fn encode_key(key: TermKey, ctrl: bool, alt: bool, shift: bool, mode: TermMode) -> Vec<u8> {
    let m = 1 + shift as u8 + 2 * alt as u8 + 4 * ctrl as u8;
    let kitty = mode.contains(TermMode::DISAMBIGUATE_ESC_CODES);
    let app = mode.contains(TermMode::APP_CURSOR);
    let csi_letter = |l: char| -> Vec<u8> {
        if m > 1 {
            format!("\x1b[1;{m}{l}").into_bytes()
        } else if app {
            format!("\x1bO{l}").into_bytes()
        } else {
            format!("\x1b[{l}").into_bytes()
        }
    };
    let tilde = |n: u8| -> Vec<u8> {
        if m > 1 {
            format!("\x1b[{n};{m}~").into_bytes()
        } else {
            format!("\x1b[{n}~").into_bytes()
        }
    };
    let alt_prefix = |mut v: Vec<u8>| {
        if alt {
            v.insert(0, 0x1b);
        }
        v
    };
    match key {
        TermKey::Up => csi_letter('A'),
        TermKey::Down => csi_letter('B'),
        TermKey::Right => csi_letter('C'),
        TermKey::Left => csi_letter('D'),
        TermKey::Home => csi_letter('H'),
        TermKey::End => csi_letter('F'),
        TermKey::PageUp => tilde(5),
        TermKey::PageDown => tilde(6),
        TermKey::Delete => tilde(3),
        TermKey::Insert => tilde(2),
        TermKey::Escape if kitty => {
            if m > 1 {
                format!("\x1b[27;{m}u").into_bytes()
            } else {
                b"\x1b[27u".to_vec()
            }
        }
        TermKey::Escape => alt_prefix(vec![0x1b]),
        TermKey::Enter if kitty && m > 1 => format!("\x1b[13;{m}u").into_bytes(),
        TermKey::Enter => alt_prefix(vec![b'\r']),
        TermKey::Tab if shift && !ctrl && !alt => b"\x1b[Z".to_vec(),
        TermKey::Tab if kitty && m > 1 => format!("\x1b[9;{m}u").into_bytes(),
        TermKey::Tab => alt_prefix(vec![b'\t']),
        TermKey::Backspace if kitty && m > 1 => format!("\x1b[127;{m}u").into_bytes(),
        TermKey::Backspace if ctrl => alt_prefix(vec![0x08]),
        TermKey::Backspace => alt_prefix(vec![0x7f]),
    }
}

/// Encode typed text, applying Ctrl/Alt from the on-screen modifier keys.
pub fn encode_text(text: &str, ctrl: bool, alt: bool, mode: TermMode) -> Vec<u8> {
    let kitty = mode.contains(TermMode::DISAMBIGUATE_ESC_CODES);
    let mut out = Vec::new();
    for ch in text.chars() {
        let ch = if ch == '\n' { '\r' } else { ch };
        if ctrl {
            let lower = ch.to_ascii_lowercase();
            if kitty && lower.is_ascii_alphanumeric() {
                let m = 1 + 2 * alt as u8 + 4;
                out.extend(format!("\x1b[{};{m}u", lower as u32).into_bytes());
                continue;
            }
            let code = match lower {
                'a'..='z' => Some(lower as u8 - b'a' + 1),
                ' ' | '@' | '2' => Some(0),
                '[' | '3' => Some(0x1b),
                '\\' | '4' => Some(0x1c),
                ']' | '5' => Some(0x1d),
                '^' | '6' => Some(0x1e),
                '_' | '-' | '7' => Some(0x1f),
                '?' | '8' => Some(0x7f),
                _ => None,
            };
            if let Some(code) = code {
                if alt {
                    out.push(0x1b);
                }
                out.push(code);
                continue;
            }
        }
        if alt {
            if kitty && ch.is_ascii_alphanumeric() {
                out.extend(format!("\x1b[{};3u", ch as u32).into_bytes());
                continue;
            }
            out.push(0x1b);
        }
        let mut buf = [0u8; 4];
        out.extend_from_slice(ch.encode_utf8(&mut buf).as_bytes());
    }
    out
}

pub fn encode_paste(text: &str, bracketed: bool) -> Vec<u8> {
    let text = text.replace("\r\n", "\n");
    if bracketed {
        let clean = text.replace("\x1b[201~", "");
        format!("\x1b[200~{clean}\x1b[201~").into_bytes()
    } else {
        text.replace('\n', "\r").into_bytes()
    }
}

#[derive(uniffi::Object)]
pub struct TerminalSession {
    engine: Mutex<Engine>,
    hc: Arc<Hc>,
    channel: u32,
    automatic_input: bool,
    closed: AtomicBool,
    dirty: AtomicBool,
    listener: Arc<dyn TerminalListener>,
    /// The attached terminal (`t7` or `machine/t7`).
    pub address: String,
}

/// A negotiated attach stream on a herdr-core connection.
pub(crate) struct AttachStream {
    pub hc: Arc<Hc>,
    pub channel: u32,
    pub address: String,
    pub automatic_input: bool,
}

impl TerminalSession {
    pub(crate) fn start(
        stream: AttachStream,
        cols: u16,
        rows: u16,
        theme: TermTheme,
        listener: Arc<dyn TerminalListener>,
    ) -> Arc<Self> {
        let AttachStream {
            hc,
            channel,
            address,
            automatic_input,
        } = stream;
        let session = Arc::new(TerminalSession {
            engine: Mutex::new(Engine::new(cols, rows, theme)),
            hc: hc.clone(),
            channel,
            automatic_input,
            closed: AtomicBool::new(false),
            dirty: AtomicBool::new(false),
            listener,
            address,
        });
        let (tx, rx) = mpsc::unbounded_channel();
        hc.register(channel, tx);
        let pump = session.clone();
        tokio::spawn(async move { pump.pump(rx).await });
        session
    }

    async fn pump(self: Arc<Self>, mut rx: mpsc::UnboundedReceiver<StreamMsg>) {
        while let Some(msg) = rx.recv().await {
            match msg {
                StreamMsg::Data(bytes) => {
                    let mut batch = bytes;
                    // Fold everything already queued into one parse + one notification.
                    let mut tail = None;
                    while let Ok(next) = rx.try_recv() {
                        match next {
                            StreamMsg::Data(more) => batch.extend_from_slice(&more),
                            other => {
                                tail = Some(other);
                                break;
                            }
                        }
                    }
                    self.feed(&batch);
                    self.hc.credit(self.channel, batch.len());
                    if let Some(t) = tail
                        && !self.control(t)
                    {
                        return;
                    }
                }
                other => {
                    if !self.control(other) {
                        return;
                    }
                }
            }
        }
    }

    /// Handle a non-data message; false once the stream is over.
    fn control(&self, msg: StreamMsg) -> bool {
        match msg {
            StreamMsg::Data(_) => true,
            StreamMsg::Resize(c, r) => {
                self.engine.lock().unwrap().resize(c, r);
                self.mark_dirty();
                true
            }
            StreamMsg::Close(reason) => {
                self.closed.store(true, Ordering::SeqCst);
                self.listener.on_closed(TerminalEnd::parse(&reason));
                false
            }
        }
    }

    fn feed(&self, bytes: &[u8]) {
        let events = {
            let mut e = self.engine.lock().unwrap();
            let Engine { term, parser, .. } = &mut *e;
            parser.advance(term, bytes);
            std::mem::take(&mut *e.events.0.lock().unwrap())
        };
        for ev in events {
            match ev {
                Event::PtyWrite(reply) => self.write(reply.as_bytes(), true),
                Event::Title(t) => self.listener.on_title(t),
                Event::ResetTitle => self.listener.on_title(String::new()),
                Event::Bell => self.listener.on_bell(),
                _ => {}
            }
        }
        self.mark_dirty();
    }

    fn mark_dirty(&self) {
        if !self.dirty.swap(true, Ordering::SeqCst) {
            self.listener.on_frame();
        }
    }

    fn write(&self, bytes: &[u8], automatic: bool) {
        if bytes.is_empty() || self.closed.load(Ordering::SeqCst) {
            return;
        }
        let kind = if automatic && self.automatic_input {
            hc::AUTOMATIC_INPUT
        } else {
            hc::DATA
        };
        self.hc.send(self.channel, kind, bytes);
    }

    fn mode(&self) -> TermMode {
        *self.engine.lock().unwrap().term.mode()
    }

    fn snap_to_bottom(&self) {
        let mut e = self.engine.lock().unwrap();
        if e.term.grid().display_offset() != 0 {
            e.term.scroll_display(Scroll::Bottom);
            drop(e);
            self.mark_dirty();
        }
    }
}

#[uniffi::export]
impl TerminalSession {
    pub fn address(&self) -> String {
        self.address.clone()
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// Current screen as styled runs; clears the pending-frame flag.
    pub fn snapshot(&self) -> TermFrame {
        self.dirty.store(false, Ordering::SeqCst);
        self.engine.lock().unwrap().frame()
    }

    pub fn set_theme(&self, theme: TermTheme) {
        self.engine.lock().unwrap().theme = theme;
        self.mark_dirty();
    }

    /// Resize the program (claims control of the grid).
    pub fn resize(&self, cols: u16, rows: u16) {
        self.engine.lock().unwrap().resize(cols, rows);
        let mut p = Vec::with_capacity(4);
        p.extend_from_slice(&cols.to_le_bytes());
        p.extend_from_slice(&rows.to_le_bytes());
        self.hc.send(self.channel, hc::RESIZE, &p);
        self.mark_dirty();
    }

    /// Follow a size change made elsewhere without claiming control.
    pub fn set_local_size(&self, cols: u16, rows: u16) {
        let mut e = self.engine.lock().unwrap();
        let g = e.term.grid();
        if g.columns() == cols as usize && g.screen_lines() == rows as usize {
            return;
        }
        e.resize(cols, rows);
        drop(e);
        self.mark_dirty();
    }

    pub fn send_text(&self, text: String, ctrl: bool, alt: bool) {
        let bytes = encode_text(&text, ctrl, alt, self.mode());
        self.snap_to_bottom();
        self.write(&bytes, false);
    }

    pub fn send_key(&self, key: TermKey, ctrl: bool, alt: bool, shift: bool) {
        let bytes = encode_key(key, ctrl, alt, shift, self.mode());
        self.snap_to_bottom();
        self.write(&bytes, false);
    }

    /// Paste text (bracketed when the program asked for it).
    pub fn paste(&self, text: String) {
        let bytes = encode_paste(&text, self.mode().contains(TermMode::BRACKETED_PASTE));
        self.snap_to_bottom();
        self.write(&bytes, false);
    }

    /// Scroll by whole lines (positive = back in history). Full-screen
    /// programs get wheel events or arrow keys, as a desktop terminal sends.
    pub fn scroll(&self, lines: i32) {
        if lines == 0 {
            return;
        }
        let mode = self.mode();
        if mode.contains(TermMode::ALT_SCREEN) {
            let (cols, rows) = {
                let e = self.engine.lock().unwrap();
                (e.term.grid().columns(), e.term.grid().screen_lines())
            };
            let n = lines.unsigned_abs().min(rows as u32);
            let mut out = Vec::new();
            if mode.intersects(TermMode::MOUSE_MODE) {
                let button = if lines > 0 { 64 } else { 65 };
                let (x, y) = (cols / 2 + 1, rows / 2 + 1);
                for _ in 0..n {
                    if mode.contains(TermMode::SGR_MOUSE) {
                        out.extend(format!("\x1b[<{button};{x};{y}M").into_bytes());
                    } else {
                        out.extend_from_slice(&[
                            0x1b,
                            b'[',
                            b'M',
                            32 + button as u8,
                            (32 + x).min(255) as u8,
                            (32 + y).min(255) as u8,
                        ]);
                    }
                }
            } else if mode.contains(TermMode::ALTERNATE_SCROLL) {
                let key = if lines > 0 {
                    TermKey::Up
                } else {
                    TermKey::Down
                };
                for _ in 0..n {
                    out.extend(encode_key(key, false, false, false, mode));
                }
            }
            self.write(&out, false);
            return;
        }
        self.engine
            .lock()
            .unwrap()
            .term
            .scroll_display(Scroll::Delta(lines));
        self.mark_dirty();
    }

    pub fn scroll_to_bottom(&self) {
        self.snap_to_bottom();
    }

    pub fn select(&self, start_row: i32, start_col: u16, end_row: i32, end_col: u16) {
        self.engine
            .lock()
            .unwrap()
            .select(start_row, start_col, end_row, end_col);
        self.mark_dirty();
    }

    pub fn clear_selection(&self) {
        let changed = self.engine.lock().unwrap().term.selection.take().is_some();
        if changed {
            self.mark_dirty();
        }
    }

    pub fn selection_text(&self) -> String {
        self.engine
            .lock()
            .unwrap()
            .term
            .selection_to_string()
            .unwrap_or_default()
    }

    /// Detach (the program keeps running).
    pub fn detach(&self) {
        if !self.closed.swap(true, Ordering::SeqCst) {
            self.hc.send(self.channel, hc::CLOSE, &[]);
            self.hc.unregister(self.channel);
        }
    }
}

impl Drop for TerminalSession {
    fn drop(&mut self) {
        self.detach();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn theme() -> TermTheme {
        TermTheme {
            fg: 0xffdddddd,
            bg: 0xff101010,
            cursor: 0xffffffff,
            palette: (0..16).map(|i| 0xff000000 | i).collect(),
        }
    }

    #[test]
    fn arrows_follow_app_cursor_mode() {
        assert_eq!(
            encode_key(TermKey::Up, false, false, false, TermMode::empty()),
            b"\x1b[A"
        );
        assert_eq!(
            encode_key(TermKey::Up, false, false, false, TermMode::APP_CURSOR),
            b"\x1bOA"
        );
        assert_eq!(
            encode_key(TermKey::Left, true, false, false, TermMode::APP_CURSOR),
            b"\x1b[1;5D"
        );
    }

    #[test]
    fn escape_and_ctrl_under_kitty() {
        let k = TermMode::DISAMBIGUATE_ESC_CODES;
        assert_eq!(
            encode_key(TermKey::Escape, false, false, false, k),
            b"\x1b[27u"
        );
        assert_eq!(
            encode_key(TermKey::Escape, false, false, false, TermMode::empty()),
            b"\x1b"
        );
        assert_eq!(encode_text("c", true, false, TermMode::empty()), vec![3]);
        assert_eq!(encode_text("c", true, false, k), b"\x1b[99;5u");
        assert_eq!(encode_key(TermKey::Tab, false, false, true, k), b"\x1b[Z");
    }

    #[test]
    fn korean_text_is_utf8_and_newline_is_cr() {
        assert_eq!(
            encode_text("한글\n", false, false, TermMode::empty()),
            "한글\r".as_bytes()
        );
    }

    #[test]
    fn paste_brackets_and_strips_terminator() {
        assert_eq!(encode_paste("a\nb", true), b"\x1b[200~a\nb\x1b[201~");
        assert_eq!(encode_paste("x\x1b[201~y", true), b"\x1b[200~xy\x1b[201~");
        assert_eq!(encode_paste("a\r\nb", false), b"a\rb");
    }

    #[test]
    fn frame_has_wide_hangul_and_colored_runs() {
        let mut e = Engine::new(20, 3, theme());
        let Engine { term, parser, .. } = &mut e;
        parser.advance(term, "ab\x1b[31mred\x1b[0m 한x".as_bytes());
        let f = e.frame();
        let runs = &f.lines[0].runs;
        assert_eq!(runs[0].text, "ab");
        let red = runs.iter().find(|r| r.text == "red").unwrap();
        assert_eq!(red.fg, 0xff000001);
        let han = runs.iter().find(|r| r.text == "한").unwrap();
        assert_eq!((han.col, han.width), (6, 2));
        let x = runs.iter().find(|r| r.text == "x").unwrap();
        assert_eq!(x.col, 8);
        assert_eq!(f.cursor_row, 0);
        assert_eq!(f.cursor_col, 9);
    }

    #[test]
    fn osc8_splits_otherwise_identically_styled_runs() {
        let mut e = Engine::new(40, 2, theme());
        let Engine { term, parser, .. } = &mut e;
        parser.advance(
            term,
            b"x\x1b]8;;https://one.test\x1b\\ab\x1b]8;;https://two.test\x1b\\cd\x1b]8;;\x1b\\y",
        );
        let frame = e.frame();
        let runs = &frame.lines[0].runs;
        let spans: Vec<_> = runs
            .iter()
            .map(|run| (run.text.as_str(), run.uri.as_deref()))
            .collect();
        assert_eq!(
            spans,
            [
                ("x", None),
                ("ab", Some("https://one.test")),
                ("cd", Some("https://two.test")),
                ("y", None)
            ]
        );
    }

    // Guards: T3
    #[test]
    fn only_program_set_links_are_flagged_and_long_uris_are_dropped() {
        let mut e = Engine::new(60, 2, theme());
        let long = "a".repeat(MAX_URI);
        let Engine { term, parser, .. } = &mut e;
        parser.advance(
            term,
            format!(
                "https://plain.test \x1b]8;;https://osc.test\x1b\\osc\x1b]8;;\x1b\\ \
                 \x1b]8;;https://{long}\x1b\\long\x1b]8;;\x1b\\"
            )
            .as_bytes(),
        );
        let frame = e.frame();
        let links: Vec<_> = frame.lines[0]
            .runs
            .iter()
            .filter_map(|run| Some((run.uri.as_deref()?, run.flags & 64 != 0)))
            .collect();
        assert_eq!(
            links,
            [("https://plain.test", false), ("https://osc.test", true)]
        );
    }

    #[test]
    fn oversized_grids_are_clamped() {
        let mut e = Engine::new(u16::MAX, u16::MAX, theme());
        let frame = e.frame();
        assert_eq!((frame.cols, frame.rows), (MAX_COLS, MAX_ROWS));
        e.resize(300, 100);
        let frame = e.frame();
        assert_eq!((frame.cols, frame.rows), (300, 100));
        e.resize(u16::MAX, 1);
        assert_eq!(e.frame().cols, MAX_COLS);
    }

    // Guards: T3
    #[test]
    fn plain_links_trim_prose_punctuation_but_keep_balanced_delimiters() {
        let text =
            "(https://host/a_(b)). http://example.org?! /tmp/http://not-a-url file:///tmp/foo";
        let links: Vec<_> = plain_links(text).map(|(_, uri)| uri).collect();
        assert_eq!(links, ["https://host/a_(b)", "http://example.org"]);
    }

    #[test]
    fn soft_wrap_keeps_the_same_url_on_all_rows_including_scrollback() {
        let mut e = Engine::new(10, 2, theme());
        let Engine { term, parser, .. } = &mut e;
        parser.advance(term, b"(https://example.org/one).\r\nend");
        let frame = e.frame();
        assert_eq!(
            frame.lines[0].runs[0].uri.as_deref(),
            Some("https://example.org/one")
        );
        e.term.scroll_display(Scroll::Top);
        let frame = e.frame();
        assert_eq!(
            frame.lines[0].runs[1].uri.as_deref(),
            Some("https://example.org/one")
        );
        assert_eq!(
            frame.lines[1].runs[0].uri.as_deref(),
            Some("https://example.org/one")
        );
    }

    #[test]
    fn selected_text_joins_soft_wrapped_scrollback_with_wide_cells() {
        let mut e = Engine::new(10, 2, theme());
        let Engine { term, parser, .. } = &mut e;
        parser.advance(term, "first\r\n0123456789한국\r\nlast".as_bytes());
        e.select(-1, 8, 0, 3);
        e.term.scroll_display(Scroll::Top);
        assert_eq!(e.term.selection_to_string().as_deref(), Some("89한국"));
    }
}
