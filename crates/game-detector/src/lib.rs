//! Active process scanning, custom game catalog matching, and stateful
//! session tracking (`started_at_ms`) for Cafofo Rich Presence.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
use thiserror::Error;
use tokio::sync::Mutex;
use tokio::task::JoinHandle;

#[derive(Debug, Error)]
pub enum GameDetectorError {
    #[error("process scan failed: {0}")]
    ScanFailed(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DetectedProcess {
    pub pid: u32,
    pub name: String,
    pub executable_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KnownGameEntry {
    pub game_id: String,
    pub name: String,
    pub executables: Vec<String>,
    #[serde(default)]
    pub is_custom: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DetectedGame {
    pub game_id: String,
    pub game_name: String,
    pub process_name: String,
    pub pid: u32,
    #[serde(default)]
    pub is_custom: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActiveGameSession {
    pub game_id: String,
    pub game_name: String,
    pub process_name: String,
    pub pid: u32,
    pub started_at_ms: u64,
    pub is_custom: bool,
}

/// Scans active OS processes and matches them against both the synchronized
/// Supabase `game_catalog` and user-configured custom games/programs using an
/// O(1) pre-normalized executable index.
pub struct GameDetector {
    system: System,
    catalog: Vec<KnownGameEntry>,
    custom_games: Vec<KnownGameEntry>,
    /// Ordered entries: custom games first, then catalog entries.
    indexed_entries: Vec<KnownGameEntry>,
    /// Normalized lowercase executable filename -> best (lowest) index in `indexed_entries`.
    exe_name_index: HashMap<String, usize>,
    /// Normalized lowercase full executable path -> best (lowest) index in `indexed_entries`.
    full_path_index: HashMap<String, usize>,
    current_session: Option<ActiveGameSession>,
}

impl Default for GameDetector {
    fn default() -> Self {
        Self::new(Vec::new())
    }
}

impl GameDetector {
    pub fn new(catalog: Vec<KnownGameEntry>) -> Self {
        let mut detector = Self {
            system: System::new(),
            catalog,
            custom_games: Vec::new(),
            indexed_entries: Vec::new(),
            exe_name_index: HashMap::new(),
            full_path_index: HashMap::new(),
            current_session: None,
        };
        detector.rebuild_index();
        detector
    }

    pub fn update_catalog(&mut self, catalog: Vec<KnownGameEntry>) {
        self.catalog = catalog;
        self.rebuild_index();
    }

    pub fn set_custom_games(&mut self, custom_games: Vec<KnownGameEntry>) {
        self.custom_games = custom_games
            .into_iter()
            .map(|mut g| {
                g.is_custom = true;
                g
            })
            .collect();
        self.rebuild_index();
    }

    pub fn add_custom_game(&mut self, mut entry: KnownGameEntry) {
        entry.is_custom = true;
        self.custom_games.retain(|g| g.game_id != entry.game_id);
        self.custom_games.push(entry);
        self.rebuild_index();
    }

    pub fn remove_custom_game(&mut self, game_id: &str) -> bool {
        let before = self.custom_games.len();
        self.custom_games.retain(|g| g.game_id != game_id);
        let changed = self.custom_games.len() != before;
        if changed {
            self.rebuild_index();
        }
        changed
    }

    pub fn custom_games(&self) -> &[KnownGameEntry] {
        &self.custom_games
    }

    pub fn current_session(&self) -> Option<&ActiveGameSession> {
        self.current_session.as_ref()
    }

    fn rebuild_index(&mut self) {
        self.indexed_entries.clear();
        self.exe_name_index.clear();
        self.full_path_index.clear();

        self.indexed_entries
            .reserve(self.custom_games.len() + self.catalog.len());
        self.indexed_entries
            .extend(self.custom_games.iter().cloned());
        self.indexed_entries.extend(self.catalog.iter().cloned());

        for (idx, entry) in self.indexed_entries.iter().enumerate() {
            for exe in &entry.executables {
                let trimmed = exe.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let base = normalize_exe_name(trimmed);
                if !base.is_empty() {
                    self.exe_name_index.entry(base).or_insert(idx);
                }
                if trimmed.contains('\\') || trimmed.contains('/') {
                    self.full_path_index
                        .entry(trimmed.to_ascii_lowercase())
                        .or_insert(idx);
                }
            }
        }
    }

    /// Snapshots currently running OS processes (lightweight: name + exe path only).
    pub fn list_processes(&mut self) -> Vec<DetectedProcess> {
        self.refresh_processes();
        self.system
            .processes()
            .iter()
            .map(|(pid, process)| DetectedProcess {
                pid: pid.as_u32(),
                name: process.name().to_string_lossy().into_owned(),
                executable_path: process
                    .exe()
                    .map(|path| path.to_string_lossy().into_owned()),
            })
            .collect()
    }

    fn refresh_processes(&mut self) {
        self.system.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().with_exe(UpdateKind::OnlyIfNotSet),
        );
    }

    /// Scans active processes directly against the O(1) index without cloning all OS processes.
    pub fn scan_active_games(&mut self) -> Result<Vec<DetectedGame>, GameDetectorError> {
        if self.indexed_entries.is_empty() {
            return Ok(Vec::new());
        }
        self.refresh_processes();
        Ok(self.match_live_system_processes())
    }

    /// Polls active processes and returns `Some(new_state)` **only** when the
    /// active game changes or closes. Keeps the original `started_at_ms` while
    /// the same game remains open.
    pub fn poll_change(&mut self) -> Option<Option<ActiveGameSession>> {
        if self.indexed_entries.is_empty() {
            return self.reconcile_matches(&[], current_unix_ms());
        }
        self.refresh_processes();
        let matches = self.match_live_system_processes();
        self.reconcile_matches(&matches, current_unix_ms())
    }

    fn match_live_system_processes(&self) -> Vec<DetectedGame> {
        let mut matched_by_entry: Vec<(usize, DetectedGame)> = Vec::new();
        let mut seen_game_ids = HashSet::new();

        for (pid, process) in self.system.processes() {
            let name_cow = process.name().to_string_lossy();
            let mut matched_idx = self.lookup_name(&name_cow);

            if matched_idx.is_none() {
                if let Some(exe_path) = process.exe() {
                    matched_idx = self.lookup_path(exe_path);
                }
            }

            if let Some(entry_idx) = matched_idx {
                let entry = &self.indexed_entries[entry_idx];
                if seen_game_ids.insert(entry.game_id.as_str()) {
                    matched_by_entry.push((
                        entry_idx,
                        DetectedGame {
                            game_id: entry.game_id.clone(),
                            game_name: entry.name.clone(),
                            process_name: name_cow.into_owned(),
                            pid: pid.as_u32(),
                            is_custom: entry.is_custom,
                        },
                    ));
                }
            }
        }

        // Preserve strict priority order (custom games first, then catalog order)
        matched_by_entry.sort_unstable_by_key(|(idx, _)| *idx);
        matched_by_entry.into_iter().map(|(_, g)| g).collect()
    }

    fn lookup_name(&self, raw_name: &str) -> Option<usize> {
        let trimmed = raw_name.trim();
        if trimmed.is_empty() {
            return None;
        }
        // Fast stack-friendly lowercase check for ASCII executable names
        let normalized = normalize_exe_name(trimmed);
        self.exe_name_index.get(&normalized).copied()
    }

    fn lookup_path(&self, exe_path: &Path) -> Option<usize> {
        if !self.full_path_index.is_empty() {
            let full_lower = exe_path.to_string_lossy().trim().to_ascii_lowercase();
            if let Some(&idx) = self.full_path_index.get(&full_lower) {
                return Some(idx);
            }
        }
        let file_name = exe_path.file_name()?.to_string_lossy();
        let normalized = normalize_exe_name(&file_name);
        self.exe_name_index.get(&normalized).copied()
    }

    fn reconcile_matches(
        &mut self,
        matches: &[DetectedGame],
        now_ms: u64,
    ) -> Option<Option<ActiveGameSession>> {
        match (&self.current_session, matches.is_empty()) {
            (None, true) => None,
            (Some(_), true) => {
                self.current_session = None;
                Some(None)
            }
            (Some(current), false) => {
                // Custom user entries always have strict priority over global catalog games.
                let custom_override =
                    !current.is_custom && matches.first().is_some_and(|m| m.is_custom);
                if !custom_override {
                    if let Some(still_running) =
                        matches.iter().find(|m| m.game_id == current.game_id)
                    {
                        if let Some(session) = self.current_session.as_mut() {
                            session.pid = still_running.pid;
                            session.process_name = still_running.process_name.clone();
                        }
                        return None;
                    }
                }

                let next = &matches[0];
                let session = ActiveGameSession {
                    game_id: next.game_id.clone(),
                    game_name: next.game_name.clone(),
                    process_name: next.process_name.clone(),
                    pid: next.pid,
                    started_at_ms: now_ms,
                    is_custom: next.is_custom,
                };
                self.current_session = Some(session.clone());
                Some(Some(session))
            }
            (None, false) => {
                let next = &matches[0];
                let session = ActiveGameSession {
                    game_id: next.game_id.clone(),
                    game_name: next.game_name.clone(),
                    process_name: next.process_name.clone(),
                    pid: next.pid,
                    started_at_ms: now_ms,
                    is_custom: next.is_custom,
                };
                self.current_session = Some(session.clone());
                Some(Some(session))
            }
        }
    }
}

/// Spawns an asynchronous background loop polling active processes at `interval`
/// and invoking `on_change` only when the active game starts, switches, or stops.
pub fn spawn_detection_loop<F>(
    detector: Arc<Mutex<GameDetector>>,
    interval: Duration,
    mut on_change: F,
) -> JoinHandle<()>
where
    F: FnMut(Option<ActiveGameSession>) + Send + 'static,
{
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        loop {
            ticker.tick().await;
            let changed = {
                let mut guard = detector.lock().await;
                guard.poll_change()
            };
            if let Some(next_session) = changed {
                tracing::debug!(?next_session, "active game presence changed");
                on_change(next_session);
            }
        }
    })
}

#[cfg(test)]
fn match_processes_against_entries(
    processes: &[DetectedProcess],
    custom_games: &[KnownGameEntry],
    catalog: &[KnownGameEntry],
) -> Vec<DetectedGame> {
    let mut detector = GameDetector::new(catalog.to_vec());
    detector.set_custom_games(custom_games.to_vec());

    let mut matched_by_entry: Vec<(usize, DetectedGame)> = Vec::new();
    let mut seen_game_ids = HashSet::new();

    for process in processes {
        let mut matched_idx = detector.lookup_name(&process.name);
        if matched_idx.is_none() {
            if let Some(exe_path) = process.executable_path.as_deref() {
                matched_idx = detector.lookup_path(Path::new(exe_path));
            }
        }
        if let Some(entry_idx) = matched_idx {
            let entry = &detector.indexed_entries[entry_idx];
            if seen_game_ids.insert(entry.game_id.as_str()) {
                matched_by_entry.push((
                    entry_idx,
                    DetectedGame {
                        game_id: entry.game_id.clone(),
                        game_name: entry.name.clone(),
                        process_name: process.name.clone(),
                        pid: process.pid,
                        is_custom: entry.is_custom,
                    },
                ));
            }
        }
    }

    matched_by_entry.sort_unstable_by_key(|(idx, _)| *idx);
    matched_by_entry.into_iter().map(|(_, g)| g).collect()
}

fn normalize_exe_name(raw: &str) -> String {
    let trimmed = raw.trim();
    let file_part = trimmed.rsplit(['\\', '/']).next().unwrap_or(trimmed);
    file_part.to_ascii_lowercase()
}

fn current_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reconcile_preserves_started_at_and_emits_only_on_change() {
        let mut detector = GameDetector::new(vec![KnownGameEntry {
            game_id: "cs2".into(),
            name: "Counter-Strike 2".into(),
            executables: vec!["cs2.exe".into()],
            is_custom: false,
        }]);

        let match_cs2 = vec![DetectedGame {
            game_id: "cs2".into(),
            game_name: "Counter-Strike 2".into(),
            process_name: "cs2.exe".into(),
            pid: 1234,
            is_custom: false,
        }];

        // Initial start emits change
        let first = detector.reconcile_matches(&match_cs2, 1000);
        assert_eq!(
            first,
            Some(Some(ActiveGameSession {
                game_id: "cs2".into(),
                game_name: "Counter-Strike 2".into(),
                process_name: "cs2.exe".into(),
                pid: 1234,
                started_at_ms: 1000,
                is_custom: false,
            }))
        );

        // Consecutive tick with same game emits None and preserves started_at_ms=1000
        assert_eq!(detector.reconcile_matches(&match_cs2, 6000), None);
        assert_eq!(detector.current_session().unwrap().started_at_ms, 1000);

        // Closing game emits Some(None)
        assert_eq!(detector.reconcile_matches(&[], 11000), Some(None));
        assert!(detector.current_session().is_none());
    }

    #[test]
    fn custom_games_take_priority_over_catalog_regardless_of_process_order() {
        let processes = vec![
            DetectedProcess {
                pid: 100,
                name: "cs2.exe".into(),
                executable_path: None,
            },
            DetectedProcess {
                pid: 200,
                name: "eldenring.exe".into(),
                executable_path: Some("C:\\Games\\eldenring.exe".into()),
            },
        ];
        let catalog = vec![KnownGameEntry {
            game_id: "cs2".into(),
            name: "Counter-Strike 2".into(),
            executables: vec!["cs2.exe".into()],
            is_custom: false,
        }];
        let custom = vec![KnownGameEntry {
            game_id: "custom:elden-ring".into(),
            name: "Elden Ring".into(),
            executables: vec!["eldenring.exe".into()],
            is_custom: true,
        }];

        let matches = match_processes_against_entries(&processes, &custom, &catalog);
        assert_eq!(matches.len(), 2);
        assert_eq!(matches[0].game_id, "custom:elden-ring");
        assert!(matches[0].is_custom);
    }

    #[test]
    fn indexed_lookup_matches_case_insensitively_and_by_full_path() {
        let processes = vec![DetectedProcess {
            pid: 777,
            name: "Launcher.exe".into(),
            executable_path: Some("D:\\Games\\MyTitle\\GameBin.EXE".into()),
        }];
        let catalog = vec![KnownGameEntry {
            game_id: "my-title".into(),
            name: "My Title".into(),
            executables: vec!["gamebin.exe".into()],
            is_custom: false,
        }];

        let matches = match_processes_against_entries(&processes, &[], &catalog);
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].game_id, "my-title");
        assert_eq!(matches[0].pid, 777);
    }
}
