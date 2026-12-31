use rodio::{Decoder, DeviceSinkBuilder, MixerDeviceSink, Player, Source};
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueItem {
    pub id: i64,
    pub path: String,
    pub duration: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackState {
    pub current_id: Option<i64>,
    pub playing: bool,
    pub paused: bool,
    pub position: f64,
    pub duration: f64,
    pub volume: f32,
    pub shuffle: bool,
    pub repeat_mode: String,
    pub finished: bool,
    pub error: Option<String>,
}

impl Default for PlaybackState {
    fn default() -> Self {
        Self {
            current_id: None,
            playing: false,
            paused: false,
            position: 0.0,
            duration: 0.0,
            volume: 0.8,
            shuffle: false,
            repeat_mode: "off".into(),
            finished: false,
            error: None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RepeatMode {
    Off,
    One,
    All,
}

impl RepeatMode {
    pub fn parse(value: &str) -> Self {
        match value {
            "one" => Self::One,
            "all" => Self::All,
            _ => Self::Off,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::One => "one",
            Self::All => "all",
        }
    }
}

pub enum EngineCommand {
    PlayQueue(Vec<QueueItem>, usize),
    TogglePause,
    Next,
    Prev,
    Seek(f64),
    SetVolume(f32),
    SetShuffle(bool),
    SetRepeat(RepeatMode),
    Stop,
}

#[derive(Clone)]
pub struct PlaybackService {
    tx: Sender<EngineCommand>,
    shared: Arc<Mutex<PlaybackState>>,
}

impl PlaybackService {
    pub fn start() -> Result<Self, String> {
        let shared = Arc::new(Mutex::new(PlaybackState::default()));
        let (tx, rx) = mpsc::channel();
        let thread_shared = shared.clone();
        thread::Builder::new()
            .name("vk-player-audio".into())
            .spawn(move || engine_thread(rx, thread_shared))
            .map_err(|e| format!("Аудиопоток не запущен: {e}"))?;
        Ok(Self { tx, shared })
    }

    pub fn state(&self) -> PlaybackState {
        self.shared
            .lock()
            .map(|s| s.clone())
            .unwrap_or_default()
    }

    pub fn send(&self, command: EngineCommand) -> Result<(), String> {
        self.tx
            .send(command)
            .map_err(|_| "Аудиодвижок недоступен".to_string())
    }
}

fn engine_thread(rx: Receiver<EngineCommand>, shared: Arc<Mutex<PlaybackState>>) {
    let stream = match DeviceSinkBuilder::open_default_sink() {
        Ok(stream) => stream,
        Err(error) => {
            let message = format!("Не удалось открыть аудиоустройство: {error}");
            if let Ok(mut state) = shared.lock() {
                state.error = Some(message.clone());
            }
            while let Ok(command) = rx.recv() {
                if matches!(command, EngineCommand::PlayQueue(..)) {
                    if let Ok(mut state) = shared.lock() {
                        state.error = Some(message.clone());
                    }
                }
            }
            return;
        }
    };

    let mut engine = Engine::new(stream, shared);
    loop {
        match rx.recv_timeout(Duration::from_millis(80)) {
            Ok(command) => engine.handle(command),
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }
        engine.tick();
    }
}

fn shuffle_indices(values: &mut [usize]) {
    let seed = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0x9E37_79B9_7F4A_7C15)
        | 1;
    let mut state = seed;
    for i in (1..values.len()).rev() {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        let j = (state as usize) % (i + 1);
        values.swap(i, j);
    }
}

struct Engine {
    _stream: MixerDeviceSink,
    sink: Option<Player>,
    queue: Vec<QueueItem>,
    order: Vec<usize>,
    order_pos: usize,
    current_index: Option<usize>,
    shuffle: bool,
    repeat: RepeatMode,
    volume: f32,
    playing: bool,
    paused: bool,
    finished: bool,
    anchor: Instant,
    anchor_pos: f64,
    duration: f64,
    error: Option<String>,
    shared: Arc<Mutex<PlaybackState>>,
}

impl Engine {
    fn new(stream: MixerDeviceSink, shared: Arc<Mutex<PlaybackState>>) -> Self {
        Self {
            _stream: stream,
            sink: None,
            queue: Vec::new(),
            order: Vec::new(),
            order_pos: 0,
            current_index: None,
            shuffle: false,
            repeat: RepeatMode::Off,
            volume: 0.8,
            playing: false,
            paused: false,
            finished: false,
            anchor: Instant::now(),
            anchor_pos: 0.0,
            duration: 0.0,
            error: None,
            shared,
        }
    }

    fn live_position(&self) -> f64 {
        let position = if self.playing && !self.paused && self.sink.is_some() {
            self.anchor_pos + self.anchor.elapsed().as_secs_f64()
        } else {
            self.anchor_pos
        };
        position.clamp(0.0, self.duration.max(0.0))
    }

    fn current_item(&self) -> Option<&QueueItem> {
        self.current_index.and_then(|index| self.queue.get(index))
    }

    fn sync(&self) {
        if let Ok(mut state) = self.shared.lock() {
            state.current_id = self.current_item().map(|item| item.id);
            state.playing = self.playing;
            state.paused = self.paused;
            state.position = self.live_position();
            state.duration = self.duration;
            state.volume = self.volume;
            state.shuffle = self.shuffle;
            state.repeat_mode = self.repeat.as_str().into();
            state.finished = self.finished;
            state.error = self.error.clone();
        }
    }

    fn rebuild_order(&mut self, current_index: Option<usize>) {
        let length = self.queue.len();
        self.order.clear();
        if length == 0 {
            self.order_pos = 0;
            return;
        }
        if self.shuffle {
            let first = current_index.unwrap_or(0).min(length - 1);
            let mut rest: Vec<usize> = (0..length).filter(|index| *index != first).collect();
            shuffle_indices(&mut rest);
            self.order.push(first);
            self.order.extend(rest);
            self.order_pos = 0;
        } else {
            self.order.extend(0..length);
            self.order_pos = current_index.unwrap_or(0).min(length - 1);
        }
    }

    fn handle(&mut self, command: EngineCommand) {
        match command {
            EngineCommand::PlayQueue(items, start) => {
                if let Some(sink) = self.sink.take() {
                    sink.stop();
                }
                self.queue = items;
                self.current_index = None;
                self.playing = false;
                self.paused = false;
                self.finished = false;
                self.error = None;
                self.duration = 0.0;
                self.anchor_pos = 0.0;
                self.anchor = Instant::now();
                if self.queue.is_empty() {
                    self.order.clear();
                    self.order_pos = 0;
                    self.sync();
                    return;
                }
                let start = start.min(self.queue.len() - 1);
                self.rebuild_order(Some(start));
                let order_pos = if self.shuffle { 0 } else { start };
                self.order_pos = order_pos;
                if let Some(index) = self.order.get(self.order_pos).copied() {
                    self.start_item(index);
                } else {
                    self.sync();
                }
            }
            EngineCommand::TogglePause => self.toggle_pause(),
            EngineCommand::Next => self.skip_next(),
            EngineCommand::Prev => self.skip_prev(),
            EngineCommand::Seek(seconds) => self.seek(seconds),
            EngineCommand::SetVolume(volume) => {
                self.volume = volume.clamp(0.0, 1.0);
                if let Some(sink) = &self.sink {
                    sink.set_volume(self.volume);
                }
                self.sync();
            }
            EngineCommand::SetShuffle(enabled) => {
                self.shuffle = enabled;
                if !self.queue.is_empty() {
                    let current = self.current_index;
                    self.rebuild_order(current);
                }
                self.sync();
            }
            EngineCommand::SetRepeat(mode) => {
                self.repeat = mode;
                self.sync();
            }
            EngineCommand::Stop => {
                if let Some(sink) = self.sink.take() {
                    sink.stop();
                }
                self.queue.clear();
                self.order.clear();
                self.order_pos = 0;
                self.current_index = None;
                self.playing = false;
                self.paused = false;
                self.finished = false;
                self.error = None;
                self.duration = 0.0;
                self.anchor_pos = 0.0;
                self.anchor = Instant::now();
                self.sync();
            }
        }
    }

    fn start_item(&mut self, index: usize) {
        if let Some(sink) = self.sink.take() {
            sink.stop();
        }
        let Some(item) = self.queue.get(index).cloned() else {
            return;
        };
        self.current_index = Some(index);
        self.order_pos = self
            .order
            .iter()
            .position(|candidate| *candidate == index)
            .unwrap_or(self.order_pos);
        self.duration = item.duration.max(0.0);
        self.anchor = Instant::now();
        self.anchor_pos = 0.0;

        let failed = |engine: &mut Engine, message: String| {
            engine.playing = false;
            engine.paused = false;
            engine.finished = true;
            engine.error = Some(message);
            engine.sink = None;
            engine.anchor = Instant::now();
            engine.anchor_pos = 0.0;
            engine.sync();
        };

        let file = match File::open(&item.path) {
            Ok(file) => file,
            Err(error) => {
                failed(self, format!("Файл не открыт: {error}"));
                return;
            }
        };
        // Symphonia's decoder can panic while probing unusual/corrupt files
        // (Rodio 0.20 turns some seek errors into `unreachable!`). A single bad
        // file must never kill the audio thread, so decode probing is isolated.
        let decoded = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            Decoder::try_from(file)
        }));
        let decoder = match decoded {
            Ok(Ok(decoder)) => decoder,
            Ok(Err(error)) => {
                failed(self, format!("Формат не поддерживается: {error}"));
                return;
            }
            Err(_) => {
                failed(self, "Формат не поддерживается: ошибка декодера".into());
                return;
            }
        };
        // The indexed duration (from audio tags) is usually more accurate than
        // the container's approximation. Use the decoder only as a fallback.
        if self.duration <= 0.0 {
            let decoder_duration = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                decoder.total_duration()
            }))
            .ok()
            .flatten();
            if let Some(decoder_duration) = decoder_duration {
                let seconds = decoder_duration.as_secs_f64();
                if seconds > 0.0 {
                    self.duration = seconds;
                }
            }
        }
        let sink = Player::connect_new(self._stream.mixer());
        sink.set_volume(self.volume);
        sink.append(decoder);
        self.sink = Some(sink);
        self.playing = true;
        self.paused = false;
        self.finished = false;
        self.error = None;
        self.anchor = Instant::now();
        self.anchor_pos = 0.0;
        self.sync();
    }

    fn toggle_pause(&mut self) {
        if self.queue.is_empty() {
            return;
        }
        if self.finished || self.sink.is_none() {
            let index = self
                .current_index
                .or_else(|| self.order.get(self.order_pos).copied())
                .unwrap_or(0);
            self.start_item(index);
            return;
        }
        if self.paused {
            if let Some(sink) = &self.sink {
                sink.play();
            }
            self.paused = false;
            self.playing = true;
            self.anchor = Instant::now();
        } else {
            let position = self.live_position();
            if let Some(sink) = &self.sink {
                sink.pause();
            }
            self.anchor_pos = position;
            self.anchor = Instant::now();
            self.playing = false;
            self.paused = true;
        }
        self.sync();
    }

    fn skip_next(&mut self) {
        if self.queue.is_empty() {
            return;
        }
        let next = if self.order_pos + 1 < self.order.len() {
            Some(self.order_pos + 1)
        } else if self.repeat == RepeatMode::All && !self.order.is_empty() {
            Some(0)
        } else {
            None
        };
        match next {
            Some(order_pos) => {
                self.order_pos = order_pos;
                if let Some(index) = self.order.get(order_pos).copied() {
                    self.start_item(index);
                }
            }
            None => self.finish_current(),
        }
    }

    fn skip_prev(&mut self) {
        if self.queue.is_empty() {
            return;
        }
        if self.sink.is_some() && !self.paused && self.live_position() > 3.0 {
            self.seek(0.0);
            return;
        }
        let previous = if self.order_pos > 0 {
            Some(self.order_pos - 1)
        } else if self.repeat == RepeatMode::All {
            Some(self.order.len().saturating_sub(1))
        } else {
            None
        };
        if let Some(order_pos) = previous {
            self.order_pos = order_pos;
            if let Some(index) = self.order.get(order_pos).copied() {
                self.start_item(index);
            }
        } else if let Some(index) = self.current_index {
            self.start_item(index);
        }
    }

    fn seek(&mut self, seconds: f64) {
        if self.duration <= 0.0 {
            return;
        }
        let Some(sink) = &self.sink else {
            return;
        };
        let target = seconds.clamp(0.0, self.duration);
        match sink.try_seek(Duration::from_secs_f64(target)) {
            Ok(()) => {
                self.anchor_pos = target;
                self.anchor = Instant::now();
                self.error = None;
            }
            Err(_) => {
                self.error = Some("Перемотка недоступна для этого файла".into());
            }
        }
        self.sync();
    }

    fn finish_current(&mut self) {
        if let Some(sink) = self.sink.take() {
            sink.stop();
        }
        self.playing = false;
        self.paused = false;
        self.finished = true;
        self.anchor_pos = self.duration;
        self.anchor = Instant::now();
        self.sync();
    }

    fn handle_natural_end(&mut self) {
        if self.repeat == RepeatMode::One {
            let index = self
                .current_index
                .or_else(|| self.order.get(self.order_pos).copied())
                .unwrap_or(0);
            self.start_item(index);
            return;
        }
        let next = self.order_pos + 1;
        if next < self.order.len() {
            self.order_pos = next;
            if let Some(index) = self.order.get(next).copied() {
                self.start_item(index);
            }
        } else if self.repeat == RepeatMode::All && !self.order.is_empty() {
            self.order_pos = 0;
            if let Some(index) = self.order.first().copied() {
                self.start_item(index);
            }
        } else {
            self.finish_current();
        }
    }

    fn tick(&mut self) {
        if !self.playing || self.paused {
            return;
        }
        let position = self.live_position();
        if let Ok(mut state) = self.shared.lock() {
            state.position = position;
        }
        let ended = self.sink.as_ref().is_some_and(Player::empty);
        if ended && self.anchor.elapsed() >= Duration::from_millis(50) {
            self.handle_natural_end();
        }
    }
}
