use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use serde::{Deserialize, Serialize};

/// Common Win32 Virtual-Key codes useful for Push-to-Talk configuration.
pub const VK_XBUTTON1: u16 = 0x05;
pub const VK_XBUTTON2: u16 = 0x06;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PushToTalkConfig {
    /// Win32 Virtual-Key code (`None` disables Push-to-Talk / uses open mic).
    pub vk_code: Option<u16>,
    /// Lightweight polling interval in milliseconds when PTT is armed & in call (defaults to 12 ms).
    pub poll_interval_ms: u64,
}

impl Default for PushToTalkConfig {
    fn default() -> Self {
        Self {
            vk_code: None,
            poll_interval_ms: 12,
        }
    }
}

/// Non-intrusive global Push-to-Talk detector using `GetAsyncKeyState`.
/// Parks completely on a `Condvar` (0 wakeups/sec, 0% CPU) whenever PTT is
/// disabled or the user is not in a voice call, and emits callbacks only on
/// press/release edge transitions.
pub struct PushToTalkMonitor {
    vk_code: Arc<AtomicU16>,
    active_in_call: Arc<AtomicBool>,
    pressed: Arc<AtomicBool>,
    stop_flag: Arc<AtomicBool>,
    wake: Arc<(Mutex<()>, Condvar)>,
    worker: Option<JoinHandle<()>>,
}

impl PushToTalkMonitor {
    pub fn start(config: PushToTalkConfig) -> Self {
        Self::start_with_callback(config, None::<fn(bool)>)
    }

    pub fn start_with_callback<F>(config: PushToTalkConfig, on_edge: Option<F>) -> Self
    where
        F: Fn(bool) + Send + Sync + 'static,
    {
        let vk_code = Arc::new(AtomicU16::new(config.vk_code.unwrap_or(0)));
        let active_in_call = Arc::new(AtomicBool::new(false));
        let pressed = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::new(AtomicBool::new(false));
        let wake = Arc::new((Mutex::new(()), Condvar::new()));

        let vk_clone = Arc::clone(&vk_code);
        let active_clone = Arc::clone(&active_in_call);
        let pressed_clone = Arc::clone(&pressed);
        let stop_clone = Arc::clone(&stop_flag);
        let wake_clone = Arc::clone(&wake);
        let poll_interval = Duration::from_millis(config.poll_interval_ms.max(5));

        let worker = thread::Builder::new()
            .name("cafofo-ptt-poller".to_string())
            .spawn(move || {
                let mut prev_pressed = false;
                loop {
                    if stop_clone.load(Ordering::Acquire) {
                        break;
                    }

                    let vk = vk_clone.load(Ordering::Acquire);
                    let active = active_clone.load(Ordering::Acquire);

                    if vk == 0 || !active {
                        if prev_pressed {
                            prev_pressed = false;
                            pressed_clone.store(false, Ordering::Release);
                            if let Some(cb) = &on_edge {
                                cb(false);
                            }
                        }

                        // Park with 0 wakeups until key/call state changes or monitor drops
                        let (lock, cvar) = &*wake_clone;
                        if let Ok(guard) = lock.lock() {
                            let _guard = cvar.wait_while(guard, |_| {
                                !stop_clone.load(Ordering::Acquire)
                                    && (vk_clone.load(Ordering::Acquire) == 0
                                        || !active_clone.load(Ordering::Acquire))
                            });
                        }
                        continue;
                    }

                    let is_down = is_vk_pressed(vk);
                    if is_down != prev_pressed {
                        prev_pressed = is_down;
                        pressed_clone.store(is_down, Ordering::Release);
                        if let Some(cb) = &on_edge {
                            cb(is_down);
                        }
                    }

                    thread::sleep(poll_interval);
                }
            })
            .ok();

        Self {
            vk_code,
            active_in_call,
            pressed,
            stop_flag,
            wake,
            worker,
        }
    }

    pub fn set_key(&self, vk_code: Option<u16>) {
        self.vk_code.store(vk_code.unwrap_or(0), Ordering::Release);
        if vk_code.is_none() {
            self.pressed.store(false, Ordering::Release);
        }
        self.notify_worker();
    }

    /// Marks whether the user is currently in a voice call.
    /// When `false`, the monitor parks with 0 wakeups/sec.
    pub fn set_active_in_call(&self, active: bool) {
        self.active_in_call.store(active, Ordering::Release);
        if !active {
            self.pressed.store(false, Ordering::Release);
        }
        self.notify_worker();
    }

    pub fn key(&self) -> Option<u16> {
        match self.vk_code.load(Ordering::Acquire) {
            0 => None,
            vk => Some(vk),
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.vk_code.load(Ordering::Acquire) != 0
    }

    pub fn is_pressed(&self) -> bool {
        self.pressed.load(Ordering::Acquire)
    }

    fn notify_worker(&self) {
        let (lock, cvar) = &*self.wake;
        let _guard = lock.lock();
        cvar.notify_all();
    }
}

impl Drop for PushToTalkMonitor {
    fn drop(&mut self) {
        self.stop_flag.store(true, Ordering::Release);
        self.notify_worker();
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }
}

#[inline]
pub fn is_vk_pressed(vk_code: u16) -> bool {
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
        let state = unsafe { GetAsyncKeyState(i32::from(vk_code)) };
        (state as u16 & 0x8000) != 0
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = vk_code;
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parked_monitor_starts_toggles_and_drops_cleanly() {
        let monitor = PushToTalkMonitor::start(PushToTalkConfig::default());
        assert!(!monitor.is_enabled());
        assert!(!monitor.is_pressed());

        monitor.set_key(Some(VK_XBUTTON1));
        assert!(monitor.is_enabled());
        monitor.set_active_in_call(true);
        thread::sleep(Duration::from_millis(20));
        monitor.set_active_in_call(false);
        monitor.set_key(None);
        assert!(!monitor.is_enabled());
        drop(monitor);
    }
}
