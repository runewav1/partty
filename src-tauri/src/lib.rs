mod backdrop;
mod bell;
mod clipboard;
mod conf_reload;
mod keybinds;
mod prefs;
mod profile_icons;
mod profiles;
mod pty;
mod runtime_actions;
mod shared_ring;
mod shell_discovery;
mod subprocess;
mod theme;
mod wbmem;
mod window_state;
mod workspaces;

use parking_lot::Mutex;
use prefs::{PersistedState, Prefs};
use pty::PtySession;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant};
use tauri::ipc::Response;
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WindowEvent};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

pub struct AppState {
    pub pty_panes: Mutex<HashMap<String, Arc<PtySession>>>,
    pub persisted: Mutex<PersistedState>,
    config: Mutex<conf_reload::ConfigFile>,
    config_watcher: Mutex<Option<notify::RecommendedWatcher>>,
    /// Debounce in-memory window geometry snapshots during move/resize.
    last_window_snapshot: Mutex<Option<Instant>>,
    /// Per-pane shell + cwd identity (for pref changes / respawn).
    pub pty_spawn_identity: Mutex<HashMap<String, String>>,
    /// Focus target for palette cwd + keyboard routing from frontend.
    pub focused_session_id: Mutex<Option<String>>,
    /// Set before programmatic destroy on hide so `ExitRequested` keeps the app alive.
    pub webview_destroyed_for_hide: AtomicBool,
    /// After recreating the main webview, hold `partty-prepare-show` until JS calls `webview_boot_complete`.
    pub defer_prepare_show_until_webview_ready: AtomicBool,
    /// Incremented whenever a delayed destroy should be invalidated (e.g. window was shown again).
    pub hide_destroy_generation: AtomicU64,
    /// SerializeAddon payloads held across destroy-on-hide (process memory only).
    pub terminal_serialize_stash: Mutex<Option<HashMap<String, String>>>,
    /// Cleared on hide; set when JS finishes stash so delayed destroy can proceed.
    pub hide_buffers_ready: AtomicBool,
    /// False until scrollback restore finishes — PTY emitter holds output meanwhile.
    pub pty_output_unlocked: AtomicBool,
    /// Current runtime capability; the persisted acrylic preference is kept separately.
    acrylic_available: AtomicBool,
}

/// Stash pane serialize payloads and release the destroy-on-hide gate.
#[tauri::command]
fn stash_terminal_buffers(
    state: State<'_, AppState>,
    buffers: HashMap<String, String>,
) -> Result<(), String> {
    *state.terminal_serialize_stash.lock() = Some(buffers);
    state.hide_buffers_ready.store(true, Ordering::SeqCst);
    Ok(())
}

#[tauri::command]
fn take_terminal_buffers(state: State<'_, AppState>) -> Option<HashMap<String, String>> {
    state.terminal_serialize_stash.lock().take()
}

/// Whether the webview was destroyed for hide (needs restore). Clears the flag.
/// `ExitRequested` must only *load* this flag — clearing there skipped rehydration.
#[tauri::command]
fn take_webview_destroyed_for_hide(state: State<'_, AppState>) -> bool {
    state
        .webview_destroyed_for_hide
        .swap(false, Ordering::SeqCst)
}

#[tauri::command]
fn set_pty_output_unlocked(state: State<'_, AppState>, unlocked: bool) {
    set_output_gate(&state, unlocked);
}

/// Gate PTY output delivery; unlocking wakes emitters holding output.
fn set_output_gate(state: &AppState, unlocked: bool) {
    state.pty_output_unlocked.store(unlocked, Ordering::SeqCst);
    if unlocked {
        for session in state.pty_panes.lock().values() {
            session.wake_output();
        }
    }
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    let is_http = trimmed
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("http://"));
    let is_https = trimmed
        .get(..8)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("https://"));
    let is_www = trimmed
        .get(..4)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("www."));
    let is_localhost = trimmed
        .get(..10)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("localhost:"));
    let is_loopback = trimmed.starts_with("127.0.0.1:")
        || trimmed.starts_with("[::1]:")
        || trimmed.starts_with("::1:");
    if !(is_http || is_https || is_www || is_localhost || is_loopback) {
        return Err("only web links are allowed".to_string());
    }
    let normalized = if is_http || is_https {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };
    open_url_in_default_browser(&normalized)
}

/// Read text or a copied file path for an interactive terminal paste.
#[tauri::command]
async fn clipboard_read_for_paste() -> Result<clipboard::PasteContent, String> {
    // Clipboard owners may provide the file or text on demand.
    tauri::async_runtime::spawn_blocking(clipboard::read_for_paste)
        .await
        .map_err(|e| e.to_string())?
}

/// Open an http(s) URL with the default browser (ShellExecuteW; replaces `opener`).
fn open_url_in_default_browser(url: &str) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let wide: Vec<u16> = OsStr::new(url)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    // SAFETY: `wide` stays alive and NUL-terminated for the duration of the
    // call; all other parameters are null (current window, default verb,
    // no arguments, no directory).
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            std::ptr::null(),
            wide.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    // Return values <= 32 are SE_ERR_* failures.
    if (result as isize) <= 32 {
        return Err(format!("ShellExecuteW failed: {}", result as isize));
    }
    Ok(())
}

fn prefs_for_spawn(
    base: &prefs::Prefs,
    shell_override: Option<&str>,
    initial_cwd: Option<String>,
) -> prefs::Prefs {
    let mut prefs = base.clone();
    if let Some(shell) = shell_override.map(str::trim).filter(|s| !s.is_empty()) {
        prefs.shell = shell.to_string();
    }
    if let Some(cwd) = initial_cwd {
        prefs.initial_cwd = Some(cwd);
    }
    prefs
}

/// Resolve prefs + optional profile for a PTY spawn.
fn resolve_spawn(
    base: &prefs::Prefs,
    profile_id: Option<&str>,
    shell: Option<&str>,
    initial_cwd: Option<String>,
    startup_override: Option<&str>,
) -> (prefs::Prefs, Option<profiles::ConnectionProfile>, String) {
    let assigned = match profile_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => match profiles::get_profile(id) {
            Ok(p) => Some(p),
            Err(e) => {
                eprintln!("partty: profile `{id}`: {e}; falling back to local shell");
                None
            }
        },
        None => None,
    };

    let spawn_profile = match assigned.as_ref() {
        Some(p) => match profiles::resolve_effective_spawn_profile(&p.id) {
            Ok(sp) => Some(sp),
            Err(e) => {
                eprintln!(
                    "partty: profile `{}`: {e}; using assigned profile for spawn",
                    p.id
                );
                assigned.clone()
            }
        },
        None => None,
    };

    let mut spawn_for_pty = spawn_profile.clone();
    if let Some(ref assigned_p) = assigned
        && let Some(ref mut sp) = spawn_for_pty
        && let Some(cmd) = profiles::resolve_assigned_startup_command(assigned_p)
    {
        sp.startup_command = Some(cmd);
    }
    // Per-spawn override (e.g. the `[editor]` split) wins over the profile's
    // own startup command; honored even without a resolvable profile.
    if let Some(cmd) = startup_override.map(str::trim).filter(|s| !s.is_empty()) {
        match spawn_for_pty.as_mut() {
            Some(sp) => sp.startup_command = Some(cmd.to_string()),
            None => {
                spawn_for_pty = Some(profiles::ConnectionProfile {
                    startup_command: Some(cmd.to_string()),
                    ..Default::default()
                });
            }
        }
    }

    let mut cwd = initial_cwd;
    if cwd.as_deref().is_none_or(|s| s.trim().is_empty())
        && let Some(pc) = assigned
            .as_ref()
            .and_then(|p| p.initial_cwd.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
    {
        cwd = Some(pc.to_string());
    }
    if assigned
        .as_ref()
        .is_some_and(|p| matches!(p.kind, profiles::ProfileKind::Ssh))
    {
        cwd = None;
    }

    let shell_from_profile = spawn_profile.as_ref().and_then(|p| match p.kind {
        profiles::ProfileKind::Local => p
            .shell
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        _ => None,
    });
    let shell_override = shell
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or(shell_from_profile);

    let spawn_prefs = prefs_for_spawn(base, shell_override.as_deref(), cwd);

    let backend_key = match spawn_profile.as_ref() {
        Some(p) if matches!(p.kind, profiles::ProfileKind::Wsl) => {
            format!(
                "wsl:{}",
                p.wsl_distro.as_deref().unwrap_or("").trim().to_lowercase()
            )
        }
        Some(p) if matches!(p.kind, profiles::ProfileKind::Ssh) => {
            let host = p
                .ssh_host
                .as_deref()
                .or(p.commandline.as_deref())
                .unwrap_or("")
                .trim()
                .to_lowercase();
            format!(
                "ssh:{}:{}:{}",
                p.ssh_user.as_deref().unwrap_or("").trim().to_lowercase(),
                p.ssh_port.map(|n| n.to_string()).unwrap_or_default(),
                host
            )
        }
        _ => spawn_prefs.shell.trim().to_lowercase(),
    };
    // Identity is assigned profile + backend only. Cwd is an initial-spawn parameter;
    // including it here killed live TUIs on summon after the user `cd`'d
    // (restored paneCwds ≠ spawn-time cwd → false mismatch → kill+respawn).
    let want = format!(
        "{}\0{}",
        assigned.as_ref().map_or("", |p| p.id.as_str()),
        backend_key,
    );

    (spawn_prefs, spawn_for_pty, want)
}

/// Parse a `#rrggbb` tint string into (r, g, b); malformed input falls back to black.
#[cfg(windows)]
fn parse_hex_tint(s: &str) -> (u8, u8, u8) {
    let hex = s.trim().trim_start_matches('#');
    if hex.len() == 6
        && let Ok(v) = u32::from_str_radix(hex, 16)
    {
        return ((v >> 16) as u8, (v >> 8) as u8, v as u8);
    }
    (0, 0, 0)
}

/// Drive the undocumented `SetWindowCompositionAttribute` (user32) accent policy
/// directly — granular acrylic control isn't exposed through public Win32 APIs or
/// tauri's effect API. Loaded at runtime like the rest of the ecosystem does.
#[cfg(windows)]
fn set_window_accent(win: &tauri::WebviewWindow, accent_state: u32, gradient_color: u32) -> bool {
    use std::ffi::c_void;
    use std::mem::transmute;
    use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};

    #[repr(C)]
    struct AccentPolicy {
        accent_state: u32,
        accent_flags: u32,
        gradient_color: u32,
        animation_id: u32,
    }

    #[repr(C)]
    struct WindowCompositionAttribData {
        attribute: u32,
        data: *mut c_void,
        size: usize,
    }

    type SetWindowCompositionAttribute =
        unsafe extern "system" fn(*mut c_void, *mut WindowCompositionAttribData) -> i32;

    let hwnd = match win.hwnd() {
        Ok(h) => h,
        Err(e) => {
            eprintln!("partty: no hwnd for {}: {e}", win.label());
            return false;
        }
    };

    let user32 = unsafe { GetModuleHandleW(windows_sys::core::w!("user32.dll")) };
    if user32.is_null() {
        return false;
    }
    let proc = unsafe {
        GetProcAddress(
            user32,
            c"SetWindowCompositionAttribute".as_ptr() as *const u8,
        )
    };
    let Some(swca) = proc.map(|f| unsafe { transmute::<_, SetWindowCompositionAttribute>(f) })
    else {
        return false;
    };

    // Acrylic uses no accent flags; blur/disabled use `2` (window-vibrancy parity).
    let accent_flags = if accent_state == 4 { 0 } else { 2 };
    let mut policy = AccentPolicy {
        accent_state,
        accent_flags,
        gradient_color,
        animation_id: 0,
    };
    let mut data = WindowCompositionAttribData {
        attribute: 0x13, // WCA_ACCENT_POLICY
        data: &mut policy as *mut AccentPolicy as *mut c_void,
        size: std::mem::size_of::<AccentPolicy>(),
    };
    unsafe { swca(hwnd.0, &mut data) != 0 }
}

/// Apply the native window backdrop for `window_effect_mode` (Windows).
/// Only "acrylic" drives a native effect (custom SWCA); "transparent" and "off"
/// clear any native effect — their visuals are CSS-driven via
/// `--partty-app-bg-alpha`.
fn apply_window_effects(
    win: &tauri::WebviewWindow,
    prefs: &prefs::Prefs,
    acrylic_available: bool,
) -> bool {
    #[cfg(windows)]
    {
        if acrylic_available
            && prefs
                .window_effect_mode
                .trim()
                .eq_ignore_ascii_case("acrylic")
        {
            let (r, g, b) = parse_hex_tint(&prefs.window_effect_acrylic_tint);
            let a =
                ((prefs.window_effect_acrylic_tint_alpha.clamp(0.0, 1.0)) * 255.0).round() as u32;
            // Acrylic rejects a zero-alpha gradient; clamp to the smallest allowed.
            let a = a.max(1);
            let gradient = (a << 24) | (u32::from(b) << 16) | (u32::from(g) << 8) | u32::from(r);
            set_window_accent(win, 4, gradient) // ACCENT_ENABLE_ACRYLICBLURBEHIND
        } else {
            set_window_accent(win, 0, 0); // ACCENT_DISABLED
            true
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (win, prefs, acrylic_available);
        false
    }
}

fn refresh_window_effects(app: &AppHandle) {
    let state = app.state::<AppState>();
    let prefs = state.persisted.lock().prefs.clone();
    let environment_available = backdrop::acrylic_available();
    let acrylic_requested = prefs
        .window_effect_mode
        .trim()
        .eq_ignore_ascii_case("acrylic");
    let mut applied = true;
    for win in app.webview_windows().values() {
        applied &= apply_window_effects(win, &prefs, environment_available);
    }
    let available = environment_available && (!acrylic_requested || applied);
    if state.acrylic_available.swap(available, Ordering::SeqCst) != available {
        let _ = app.emit("acrylic-availability-changed", available);
    }
}

fn kill_pane_session(state: &AppState, session_id: &str) {
    let session = state.pty_panes.lock().remove(session_id);
    if let Some(s) = session {
        s.kill();
    }
    state.pty_spawn_identity.lock().remove(session_id);
    let next = state.pty_panes.lock().keys().next().cloned();
    let mut f = state.focused_session_id.lock();
    if f.as_deref() == Some(session_id) {
        *f = next;
    }
}

fn clear_pty_session(state: &AppState) {
    for (_, s) in state.pty_panes.lock().drain() {
        s.kill();
    }
    state.pty_spawn_identity.lock().clear();
    *state.focused_session_id.lock() = None;
}

fn cursor_physical_position() -> (i32, i32) {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos;
    let mut pt = POINT { x: 0, y: 0 };
    unsafe {
        if GetCursorPos(&mut pt) == 0 {
            return (200, 200);
        }
    }
    (pt.x, pt.y)
}

fn position_window_near_cursor(win: &tauri::WebviewWindow, width: u32, height: u32) {
    let (cx, cy) = cursor_physical_position();
    let w = width as i32;
    let h = height as i32;
    let x = cx.saturating_sub(w / 2);
    let y = cy.saturating_sub(h / 2);
    let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
    window_state::suppress_snapshot_for(500);
}

fn position_main_at_cursor_if_prefs(app: &AppHandle) {
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    let at_cursor = app
        .try_state::<AppState>()
        .is_some_and(|state| state.persisted.lock().prefs.summon_spawn_at_cursor);
    if !at_cursor {
        return;
    }
    if let Ok(sz) = win.outer_size() {
        position_window_near_cursor(&win, sz.width, sz.height);
    }
}

/// Let the `partty-hide` handler finish serialize+stash IPC, then destroy the
/// webview from Rust so teardown cannot interrupt a pending frontend IPC promise.
fn schedule_destroy_webview_after_hide(app: &AppHandle) {
    let destroy = app
        .state::<AppState>()
        .persisted
        .lock()
        .prefs
        .destroy_webview_on_hide;
    if !destroy {
        return;
    }
    let generation = app
        .state::<AppState>()
        .hide_destroy_generation
        .fetch_add(1, Ordering::SeqCst)
        + 1;
    let app = app.clone();
    thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            {
                let st = app.state::<AppState>();
                if st.hide_destroy_generation.load(Ordering::SeqCst) != generation {
                    return;
                }
                if st.hide_buffers_ready.load(Ordering::SeqCst) || Instant::now() >= deadline {
                    break;
                }
            }
            thread::sleep(Duration::from_millis(5));
        }
        thread::sleep(Duration::from_millis(20));
        let app2 = app.clone();
        let _ = app.run_on_main_thread(move || {
            if app2
                .state::<AppState>()
                .hide_destroy_generation
                .load(Ordering::SeqCst)
                != generation
            {
                return;
            }
            app2.state::<AppState>()
                .webview_destroyed_for_hide
                .store(true, Ordering::SeqCst);
            if let Some(w) = app2.get_webview_window("main") {
                let _ = w.destroy();
            }
        });
    });
}

fn register_main_window_events(handle: &AppHandle, win: &tauri::WebviewWindow) {
    let save_handle = handle.clone();
    win.on_window_event(move |ev| {
        let state = save_handle.state::<AppState>();
        match ev {
            WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                window_state::debounced_snapshot_to_memory(
                    &save_handle,
                    &state.last_window_snapshot,
                );
            }
            WindowEvent::CloseRequested { .. } => {
                window_state::snapshot_and_save(&save_handle);
            }
            _ => {}
        }
    });
}

/// Allow installed font discovery without prompting; deny other requests.
#[cfg(windows)]
fn attach_permission_handler(win: &tauri::WebviewWindow) {
    let _ = win.with_webview(|webview| {
        use webview2_com::{
            Microsoft::Web::WebView2::Win32::{
                COREWEBVIEW2_PERMISSION_KIND_LOCAL_FONTS, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
                COREWEBVIEW2_PERMISSION_STATE_DENY,
            },
            PermissionRequestedEventHandler,
        };
        let controller = webview.controller();
        if let Ok(core) = unsafe { controller.CoreWebView2() } {
            let handler = unsafe {
                PermissionRequestedEventHandler::create(Box::new(|_sender, args| {
                    if let Some(args) = args {
                        let mut kind = Default::default();
                        args.PermissionKind(&mut kind)?;
                        let state = if kind == COREWEBVIEW2_PERMISSION_KIND_LOCAL_FONTS {
                            COREWEBVIEW2_PERMISSION_STATE_ALLOW
                        } else {
                            COREWEBVIEW2_PERMISSION_STATE_DENY
                        };
                        args.SetState(state)?;
                    }
                    Ok(())
                }))
            };
            let mut token = Default::default();
            let _ = unsafe { core.add_PermissionRequested(&handler, &mut token) };
        }
    });
}

#[cfg(not(windows))]
fn attach_permission_handler(_win: &tauri::WebviewWindow) {}

fn recreate_main_window(app: &AppHandle) -> Result<(), String> {
    let cfg = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label.as_str() == "main")
        .cloned()
        .ok_or_else(|| "tauri.conf.json: missing window with label \"main\"".to_string())?;

    let st = app.state::<AppState>().persisted.lock().clone();
    let builder = tauri::WebviewWindowBuilder::from_config(app, &cfg)
        .map_err(|e| e.to_string())?
        .visible(false);
    let win = builder.build().map_err(|e| e.to_string())?;
    attach_permission_handler(&win);

    // Always start un-maximized — show then maximize gives Windows
    // a clean visible rect to compute the maximized bounds from.
    if st.window.maximized {
        let _ = win.unmaximize();
    }

    refresh_window_effects(app);
    if !st.window.maximized {
        window_state::apply_saved_window_bounds(&win, &st.window);
    }
    // Maximize deferred to spawn_show_main_window — calling maximize()
    // before show() causes Windows to miscalculate the maximized client
    // rect, leaving a white bar at the bottom.
    let _ = win.set_skip_taskbar(st.prefs.hidden_from_taskbar);
    if st.prefs.always_on_top {
        let _ = win.set_always_on_top(true);
    }

    register_main_window_events(app, &win);
    Ok(())
}

fn spawn_show_main_window(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        // Single-instance / early paths can call this before `AppState` is managed; bail safely.
        let Some(state) = app.try_state::<AppState>() else {
            return;
        };
        let defer_prep = state
            .persisted
            .lock()
            .prefs
            .defer_window_show_until_prepared;
        state.hide_destroy_generation.fetch_add(1, Ordering::SeqCst);
        // Set before `recreate_main_window` so the first navigation cannot load JS before the flag exists
        // (otherwise `webview_boot_complete` may no-op and `partty-prepare-show` is never emitted).
        if defer_prep {
            app.state::<AppState>()
                .defer_prepare_show_until_webview_ready
                .store(true, Ordering::SeqCst);
        }
        if let Err(e) = recreate_main_window(&app) {
            eprintln!("partty: recreate main window: {e}");
            if defer_prep {
                app.state::<AppState>()
                    .defer_prepare_show_until_webview_ready
                    .store(false, Ordering::SeqCst);
            }
            return;
        }
        let Some(w) = app.get_webview_window("main") else {
            if defer_prep {
                app.state::<AppState>()
                    .defer_prepare_show_until_webview_ready
                    .store(false, Ordering::SeqCst);
            }
            return;
        };
        if defer_prep {
            // `partty-prepare-show` is emitted from `webview_boot_complete` once listeners exist.
        } else {
            position_main_at_cursor_if_prefs(&app);
            let _ = w.show();
            // Maximize AFTER show — calling maximize() before the window
            // is visible causes Windows to miscompute the maximized client rect.
            let app_state = app.state::<AppState>();
            let st = app_state.persisted.lock();
            let should_max = st.window.maximized;
            drop(st);
            if should_max {
                let _ = w.maximize();
            }
            let _ = w.set_focus();
            let _ = w.emit("partty-show", ());
        }
    });
}

fn toggle_window(app: &AppHandle) {
    let state = app.state::<AppState>();
    let Some(win) = app.get_webview_window("main") else {
        spawn_show_main_window(app.clone());
        return;
    };
    let visible = win.is_visible().unwrap_or(false);
    if visible {
        let shed = state.persisted.lock().prefs.shed_on_hide;
        if shed {
            clear_pty_session(&state);
            let _ = win.emit("pty-session-shed", ());
        }
        // When destroying the webview on hide, un-maximize before saving
        // so the persisted dimensions reflect the normal rect. The window is
        // recreated from these dimensions on next summon, then maximized after show.
        let destroy = state.persisted.lock().prefs.destroy_webview_on_hide;
        if destroy {
            let _ = win.unmaximize();
            state.hide_buffers_ready.store(false, Ordering::SeqCst);
            set_output_gate(&state, false);
        }
        window_state::snapshot_and_save(app);
        let _ = win.emit("partty-hide", ());
        if win.hide().is_ok() {
            wbmem::hidden(&win, !destroy);
        }
        schedule_destroy_webview_after_hide(app);
    } else {
        // Cancel pending destroy; live xterm still has scrollback.
        state.hide_destroy_generation.fetch_add(1, Ordering::SeqCst);
        wbmem::showing(&win);
        set_output_gate(&state, true);
        let defer = state
            .persisted
            .lock()
            .prefs
            .defer_window_show_until_prepared;
        if defer {
            state
                .defer_prepare_show_until_webview_ready
                .store(true, Ordering::SeqCst);
            let _ = win.emit("partty-prepare-show", ());
        } else {
            position_main_at_cursor_if_prefs(app);
            let _ = win.show();
            // Show → unmaximize → maximize forces Windows to recalculate
            // the client rect from scratch. maximize() on an already-maximized
            // hidden window is a no-op — the OS won't recompute the bounds.
            if state.persisted.lock().window.maximized {
                let _ = win.unmaximize();
                let _ = win.maximize();
            }
            let _ = win.set_focus();
            let _ = win.emit("partty-show", ());
        }
    }
}

/// Call from the frontend after `partty-prepare-show` listeners are registered (e.g. end of `boot()`).
/// If the main window was just recreated with deferred show, emits `partty-prepare-show` once.
/// On first boot with `window_startup_visible`, auto-shows the window.
#[tauri::command]
fn webview_boot_complete(app: AppHandle) -> Result<(), String> {
    let st = app.state::<AppState>();
    let was_deferred = st
        .defer_prepare_show_until_webview_ready
        .swap(false, Ordering::SeqCst);

    if was_deferred {
        let Some(w) = app.get_webview_window("main") else {
            return Ok(());
        };
        let _ = w.emit("partty-prepare-show", ());
        return Ok(());
    }

    let p = st.persisted.lock().prefs.clone();
    if p.window_startup_visible {
        if p.defer_window_show_until_prepared {
            st.defer_prepare_show_until_webview_ready
                .store(true, Ordering::SeqCst);
            let Some(w) = app.get_webview_window("main") else {
                return Ok(());
            };
            let _ = w.emit("partty-prepare-show", ());
        } else {
            let Some(w) = app.get_webview_window("main") else {
                return Ok(());
            };
            let _ = w.show();
            let _ = w.set_focus();
            let _ = w.emit("partty-show", ());
        }
    }

    Ok(())
}

#[tauri::command]
fn commit_show_window(app: AppHandle) -> Result<(), String> {
    let Some(win) = app.get_webview_window("main") else {
        return Err("main window missing".into());
    };
    let saved_maximized = app.state::<AppState>().persisted.lock().window.maximized;
    app.state::<AppState>()
        .hide_destroy_generation
        .fetch_add(1, Ordering::SeqCst);
    app.state::<AppState>()
        .defer_prepare_show_until_webview_ready
        .store(false, Ordering::SeqCst);
    position_main_at_cursor_if_prefs(&app);
    let _ = win.show();
    if saved_maximized {
        let _ = win.unmaximize();
        let _ = win.maximize();
    }
    let _ = win.set_focus();
    let _ = win.emit("partty-show", ());
    Ok(())
}

/// Shell spawn (process creation, WSL probing, script writes) runs on the
/// blocking pool so it never stalls the UI thread that services IPC.
#[tauri::command]
// Command signature mirrors the IPC surface; grouping the args would churn
// the frontend contract for no functional gain.
#[allow(clippy::too_many_arguments)]
async fn pty_ensure(
    app: AppHandle,
    session_id: String,
    cols: u16,
    rows: u16,
    initial_cwd: Option<String>,
    shell: Option<String>,
    profile_id: Option<String>,
    startup_command: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        pty_ensure_blocking(
            &app,
            session_id,
            cols,
            rows,
            initial_cwd,
            shell,
            profile_id,
            startup_command,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[allow(clippy::too_many_arguments)]
fn pty_ensure_blocking(
    app: &AppHandle,
    session_id: String,
    cols: u16,
    rows: u16,
    initial_cwd: Option<String>,
    shell: Option<String>,
    profile_id: Option<String>,
    startup_command: Option<String>,
) -> Result<(), String> {
    let state = app.state::<AppState>();
    let base = state.persisted.lock().prefs.clone();
    let (spawn_prefs, profile, want) = resolve_spawn(
        &base,
        profile_id.as_deref(),
        shell.as_deref(),
        initial_cwd,
        startup_command.as_deref(),
    );
    let ring = shared_ring::create(app, &session_id)?;
    let existing = {
        let panes = state.pty_panes.lock();
        let ids = state.pty_spawn_identity.lock();
        if panes.get(&session_id).is_some()
            && ids.get(&session_id).map(String::as_str) == Some(want.as_str())
        {
            panes.get(&session_id).cloned()
        } else {
            None
        }
    };
    if let Some(session) = existing {
        // Session already live (resummon after webview rebuild): re-subscribe
        // the output ring and resize.
        session.set_output_ring(ring);
        session.emit_progress(app, &session_id);
        let _ = session.resize(cols, rows);
        return Ok(());
    }
    let old = state.pty_panes.lock().remove(&session_id);
    if let Some(old) = old {
        old.kill();
        old.clear_progress(app, &session_id);
    }
    state.pty_spawn_identity.lock().remove(&session_id);

    let session = Arc::new(PtySession::spawn_with_profile(
        app.clone(),
        session_id.clone(),
        cols,
        rows,
        &spawn_prefs,
        None,
        profile.as_ref(),
        ring,
    )?);
    state.pty_panes.lock().insert(session_id.clone(), session);
    state.pty_spawn_identity.lock().insert(session_id, want);
    Ok(())
}

/// Must stay synchronous: enqueueing in IPC arrival order is what keeps
/// keystrokes ordered. The blocking pipe write happens on the session's
/// input thread.
#[tauri::command]
fn pty_write(state: State<'_, AppState>, session_id: String, data: String) -> Result<(), String> {
    let session = {
        let g = state.pty_panes.lock();
        g.get(&session_id).cloned()
    };
    let Some(s) = session else {
        return Err("no active pty for pane".into());
    };
    s.write(data.into_bytes())
}

#[tauri::command(async)]
fn pty_replay_snapshot(state: State<'_, AppState>, session_id: String) -> Result<Response, String> {
    let session = {
        let g = state.pty_panes.lock();
        g.get(&session_id).cloned()
    };
    Ok(Response::new(
        session.map(|s| s.replay_snapshot()).unwrap_or_default(),
    ))
}

/// Refresh progress for deferred panes without reattaching their output rings.
#[tauri::command(async)]
fn pty_resend_progress(app: AppHandle, state: State<'_, AppState>, session_ids: Vec<String>) {
    let sessions = {
        let panes = state.pty_panes.lock();
        session_ids
            .into_iter()
            .filter_map(|id| panes.get(&id).cloned().map(|session| (id, session)))
            .collect::<Vec<_>>()
    };
    for (id, session) in sessions {
        session.emit_progress(&app, &id);
    }
}

#[derive(serde::Deserialize)]
struct PtyResizeEntry {
    #[serde(rename = "sessionId")]
    session_id: String,
    cols: u16,
    rows: u16,
}

#[tauri::command]
fn pty_resize_batch(state: State<'_, AppState>, items: Vec<PtyResizeEntry>) -> Result<(), String> {
    if items.is_empty() {
        return Ok(());
    }
    let g = state.pty_panes.lock();
    for item in items {
        if let Some(s) = g.get(&item.session_id) {
            s.resize(item.cols, item.rows)?;
        }
    }
    Ok(())
}

#[tauri::command]
fn pty_kill_pane(state: State<'_, AppState>, session_id: String) -> Result<(), String> {
    kill_pane_session(&state, &session_id);
    Ok(())
}

#[tauri::command]
fn pty_ack_exit(state: State<'_, AppState>, session_id: String) -> Result<(), String> {
    kill_pane_session(&state, &session_id);
    Ok(())
}

#[tauri::command]
fn pty_focus_pane(state: State<'_, AppState>, session_id: String) -> Result<(), String> {
    if state.pty_panes.lock().contains_key(&session_id) {
        *state.focused_session_id.lock() = Some(session_id);
    }
    Ok(())
}

#[tauri::command]
fn get_persisted_state(state: State<'_, AppState>) -> PersistedState {
    state.persisted.lock().clone()
}

#[tauri::command]
fn get_acrylic_available(state: State<'_, AppState>) -> bool {
    state.acrylic_available.load(Ordering::SeqCst)
}

#[tauri::command]
fn list_profiles(state: State<'_, AppState>) -> Result<Vec<profiles::ProfileDto>, String> {
    let prefs = state.persisted.lock().prefs.clone();
    profiles::list_profiles(&prefs)
}

#[tauri::command]
fn set_app_theme(app: AppHandle, active: String, variant: String) -> Result<(), String> {
    let state = app.state::<AppState>();
    let session_prefs = state.config.lock().update_theme_override(&active, &variant);
    if let Some(prefs) = session_prefs {
        apply_prefs(&app, &state, prefs);
        return Ok(());
    }

    let path = prefs::config_toml_path().ok_or("could not resolve config.toml")?;
    let prefs = theme::save_selection(&path, &active, &variant)?;
    apply_file_prefs(&app, &state, prefs);
    Ok(())
}

#[tauri::command]
fn run_palette_action(app: AppHandle, input: String) -> Result<(), String> {
    use runtime_actions::Action;

    let state = app.state::<AppState>();
    let prefs = match runtime_actions::parse(&input)? {
        Action::ApplyConfig => {
            let path = prefs::config_toml_path().ok_or("could not resolve config.toml")?;
            let prefs = state
                .config
                .lock()
                .apply_from_disk(&path)
                .map_err(|error| error.message)?;
            set_config_diagnostic(&app, &state, None);
            prefs
        }
        Action::Set(preference) => state.config.lock().set_override(preference),
    };
    apply_prefs(&app, &state, prefs);
    Ok(())
}

fn apply_file_prefs(app: &AppHandle, state: &AppState, config: prefs::ConfigToml) {
    let effective = state.config.lock().set_base(config);
    set_config_diagnostic(app, state, None);
    apply_prefs(app, state, effective);
}

fn apply_prefs(app: &AppHandle, state: &AppState, prefs: Prefs) {
    let prev = {
        let mut active = state.persisted.lock();
        if active.prefs == prefs {
            return;
        }
        active.config_revision += 1;
        std::mem::replace(&mut active.prefs, prefs.clone())
    };
    // Dev-only: re-register the window toggle global shortcut when the dev
    // override changed (release builds ignore the override entirely).
    #[cfg(debug_assertions)]
    {
        let old_binding = keybinds::window_toggle_binding(&prev);
        let new_binding = keybinds::window_toggle_binding(&prefs);
        if old_binding != new_binding {
            let (old_mods, old_code) = keybinds::parse_global_shortcut(&old_binding);
            let (new_mods, new_code) = keybinds::parse_global_shortcut(&new_binding);
            let _ = app
                .global_shortcut()
                .unregister(Shortcut::new(Some(old_mods), old_code));
            if let Err(e) = app
                .global_shortcut()
                .register(Shortcut::new(Some(new_mods), new_code))
            {
                eprintln!("[partty] dev toggle re-register failed for \"{new_binding}\": {e}");
            }
        }
    }
    if let Some(w) = app.get_webview_window("main") {
        if prev.hidden_from_taskbar != prefs.hidden_from_taskbar {
            let _ = w.set_skip_taskbar(prefs.hidden_from_taskbar);
        }
        if prev.always_on_top != prefs.always_on_top {
            let _ = w.set_always_on_top(prefs.always_on_top);
        }
    }
    refresh_window_effects(app);
    let _ = app.emit("config-reloaded", ());
}

fn reload_config(app: &AppHandle, path: &std::path::Path) {
    use conf_reload::ConfigRead;

    let state = app.state::<AppState>();
    let read = state.config.lock().reload(path);
    match read {
        Ok(ConfigRead::Unchanged) => {}
        Ok(ConfigRead::Missing) => set_config_diagnostic(app, &state, None),
        Ok(ConfigRead::Loaded(prefs)) => apply_file_prefs(app, &state, *prefs),
        Err(diagnostic) => {
            eprintln!("{}", diagnostic.message.trim_end());
            set_config_diagnostic(app, &state, Some(diagnostic));
        }
    }
}

fn set_config_diagnostic(
    app: &AppHandle,
    state: &AppState,
    diagnostic: Option<conf_reload::ConfigDiagnostic>,
) {
    {
        let mut active = state.persisted.lock();
        if active.config_diagnostic == diagnostic {
            return;
        }
        active.config_diagnostic = diagnostic;
    }
    let _ = app.emit("config-diagnostic-changed", ());
}

#[tauri::command]
fn toggle_overlay(app: AppHandle) -> Result<(), String> {
    toggle_window(&app);
    Ok(())
}

/// Raise the Windows timer resolution to 1 ms for the process lifetime.
/// `recv_timeout`/`sleep` in the PTY emitter and reader threads otherwise wake
/// on the ~15.6 ms system tick, adding ~10 ms of latency to every PTY echo
/// batch. Windows resets the period when the process exits.
fn raise_timer_resolution() {
    use windows_sys::Win32::Media::timeBeginPeriod;
    // SAFETY: timeBeginPeriod takes a plain u32; period 1 is a documented value.
    unsafe {
        let _ = timeBeginPeriod(1);
    }
}

pub fn run() {
    raise_timer_resolution();
    let config_path = prefs::config_toml_path();
    let mut config = conf_reload::ConfigFile::default();
    let mut loaded = PersistedState {
        window: prefs::load_window_state(),
        ..Default::default()
    };
    if let Some(path) = &config_path {
        match config.reload(path) {
            Ok(conf_reload::ConfigRead::Loaded(prefs)) => {
                loaded.prefs = config.set_base(*prefs);
            }
            Ok(_) => {}
            Err(diagnostic) => {
                eprintln!("{}", diagnostic.message.trim_end());
                loaded.config_diagnostic = Some(diagnostic);
            }
        }
    }
    window_state::sanitize_window_state(&mut loaded.window);

    let toggle_binding = keybinds::window_toggle_binding(&loaded.prefs);
    let (toggle_mods, toggle_code) = keybinds::parse_global_shortcut(&toggle_binding);

    tauri::Builder::default()
        // Single-instance must run before global shortcuts: otherwise a second process tries to
        // register the same hotkeys and the global-shortcut plugin fails to initialize (and the
        // first instance can be left in a bad state depending on platform).
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            // `AppState` is not available until after `.manage()`; this callback can run earlier.
            let Some(state) = app.try_state::<AppState>() else {
                return;
            };
            let defer_prep = state
                .persisted
                .lock()
                .prefs
                .defer_window_show_until_prepared;
            if let Some(w) = app.get_webview_window("main") {
                wbmem::showing(&w);
                if defer_prep {
                    let _ = w.emit("partty-prepare-show", ());
                } else {
                    position_main_at_cursor_if_prefs(app);
                    let _ = w.show();
                    let _ = w.set_focus();
                    let _ = w.emit("partty-show", ());
                }
            } else if app.try_state::<AppState>().is_some() {
                spawn_show_main_window(app.clone());
            }
        }))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state != ShortcutState::Pressed {
                        return;
                    }
                    toggle_window(app);
                })
                .build(),
        )
        .manage(AppState {
            pty_panes: Mutex::new(HashMap::new()),
            persisted: Mutex::new(loaded.clone()),
            config: Mutex::new(config),
            config_watcher: Mutex::new(None),
            last_window_snapshot: Mutex::new(None),
            pty_spawn_identity: Mutex::new(HashMap::new()),
            focused_session_id: Mutex::new(None),
            webview_destroyed_for_hide: AtomicBool::new(false),
            defer_prepare_show_until_webview_ready: AtomicBool::new(false),
            hide_destroy_generation: AtomicU64::new(0),
            terminal_serialize_stash: Mutex::new(None),
            hide_buffers_ready: AtomicBool::new(true),
            pty_output_unlocked: AtomicBool::new(true),
            acrylic_available: AtomicBool::new(backdrop::acrylic_available()),
        })
        .invoke_handler(tauri::generate_handler![
            pty_ensure,
            pty_write,
            pty_replay_snapshot,
            pty_resend_progress,
            pty_resize_batch,
            pty_kill_pane,
            pty_ack_exit,
            pty_focus_pane,
            clipboard_read_for_paste,
            get_persisted_state,
            get_acrylic_available,
            wbmem::reclaim_wbmem,
            stash_terminal_buffers,
            take_terminal_buffers,
            take_webview_destroyed_for_hide,
            set_pty_output_unlocked,
            theme::list_themes,
            theme::read_theme,
            list_profiles,
            workspaces::list_workspaces,
            workspaces::read_workspace,
            set_app_theme,
            run_palette_action,
            runtime_actions::palette_action_completions,
            toggle_overlay,
            webview_boot_complete,
            commit_show_window,
            keybinds::get_keybinds,
            keybinds::set_keybind,
            keybinds::reset_keybinds,
            open_external_url,
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            let win = app
                .get_webview_window("main")
                .expect("main window must exist");

            let mut st = loaded.clone();
            window_state::sanitize_window_state(&mut st.window);
            if !st.window.maximized {
                window_state::apply_saved_window_bounds(&win, &st.window);
            }
            // Maximize is deferred to spawn_show_main_window (after show).
            let _ = win.set_skip_taskbar(st.prefs.hidden_from_taskbar);
            if st.prefs.always_on_top {
                let _ = win.set_always_on_top(true);
            }
            backdrop::register(handle.clone());
            refresh_window_effects(&handle);

            register_main_window_events(&handle, &win);
            attach_permission_handler(&win);

            // Register the summon/dismiss global shortcut from keybinds config.
            let toggle_sc = Shortcut::new(Some(toggle_mods), toggle_code);
            if let Err(e) = app.global_shortcut().register(toggle_sc) {
                eprintln!("[partty] global shortcut register failed for \"{toggle_binding}\": {e}");
            }
            if let Some(path) = config_path {
                let reload_app = handle.clone();
                let reload_path = path.clone();
                match conf_reload::watch(path.clone(), move || {
                    let app = reload_app.clone();
                    let path = reload_path.clone();
                    // Serialize reloads with theme selections on the main thread.
                    let _ = reload_app.run_on_main_thread(move || reload_config(&app, &path));
                }) {
                    Ok(watcher) => {
                        *app.state::<AppState>().config_watcher.lock() = Some(watcher);
                        // Catch any save between the startup read and watcher registration.
                        reload_config(&handle, &path);
                    }
                    Err(error) => eprintln!("ParTTY config watcher: {error}"),
                }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if matches!(event, RunEvent::Exit) {
                app.state::<AppState>().config_watcher.lock().take();
            }
            if matches!(event, RunEvent::Resumed) {
                refresh_window_effects(app);
            }
            if let RunEvent::ExitRequested { api, .. } = event {
                // Destroy-on-hide: keep the flag set for JS restore (do not clear here).
                if app
                    .state::<AppState>()
                    .webview_destroyed_for_hide
                    .load(Ordering::SeqCst)
                {
                    api.prevent_exit();
                } else {
                    window_state::snapshot_and_save(app);
                }
            }
        });
}
