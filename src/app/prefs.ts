/** Where a workspace opens when loaded: `new-tab` (default) | `replace` current tab. */
export type WorkspaceOpenMode = "new-tab" | "replace";

/** Mirrors `prefs::Prefs` JSON (snake_case). */
export type ParttyPrefs = {
	shell: string;
	shed_on_hide: boolean;
	always_on_top: boolean;
	initial_cwd: string | null;
	webgl_shed_on_hide: boolean;
	discard_buffer_on_hide: boolean;
	scrollback_lines: number;
	scrollback_search_lines: number;
	snapshot_max_lines: number;
	preload_webgl_on_startup: boolean;
	defer_window_show_until_prepared: boolean;
	destroy_webview_on_hide: boolean;
	focus_follows_cursor: boolean;
	blur_unfocused_panes: boolean;
	/** Blur radius in px for unfocused split panes (default 1.6). */
	pane_blur_radius?: number;
	pane_opacity_focused?: number;
	pane_opacity_unfocused?: number;
	pane_variable_opacity?: boolean;
	/** Slight scale emphasis on the focused split pane. */
	focus_pane_scale?: boolean;
	/** Focus scale intensity 0–1 (default 0.45). */
	pane_focus_scale_intensity?: number;
	auto_copy_selection: boolean;
	/** Right-click in the terminal pastes from the clipboard. */
	right_click_paste?: boolean;
	/** OSC 52 clipboard integration: remote programs can read/write the local clipboard. */
	osc52?: boolean;
	/**
	 * Use a sideloaded `conpty.dll`/`OpenConsole.exe` next to the binary as the
	 * ConPTY host, enabling image protocols (sixel/kitty/iTerm) that the inbox
	 * conhost filters out. Also loads the terminal image addon.
	 */
	terminal_sideload_openconsole?: boolean;
	/** Use the WebGL compatibility renderer instead of WebGPU (WebGPU is the default). */
	use_webgl?: boolean;
	/** Retain pane layouts, working directories, and tab state when the window closes. */
	retain_session_state?: boolean;
	ui_theme: string;
	ui_theme_variant: string;
	font_terminal: string;
	font_ui: string;
	session_shed_on_exit: string;
	/** `[workspaces].open_mode`. */
	workspace_open_mode?: WorkspaceOpenMode;
	summon_spawn_at_cursor: boolean;
	cursor_follow_window_move: boolean;
	/** Warp OS cursor onto the focused pane when focus context changes. */
	cursor_follow_pane_focus?: boolean;
	hidden_from_taskbar: boolean;
	/** Show the window immediately on app launch instead of waiting for summon. */
	window_startup_visible?: boolean;
	ui_disable_tooltips: boolean;
	terminal_backspace_delete_selection: boolean;
	terminal_no_gap: boolean;
	terminal_pane_gap: number;
	terminal_sandbox_padding: number;
	terminal_no_round: boolean;
	terminal_no_pane_border: boolean;
	terminal_no_focus_border: boolean;
	split_layout_style: string;
	quiet_pane_deferral: boolean;
	/** Default connection profile id for new tabs / non-inherited panes. */
	default_profile_id: string;
	/** New splits inherit the parent pane's profile. */
	inherit_profile_on_split: boolean;
	/** New splits inherit the parent pane's cwd (Windows-native path). */
	inherit_cwd_on_split: boolean;
	/** Tab on New tab / Split palette rows opens a profile picker. */
	palette_tab_profile_picker: boolean;
	/** New tabs use `default_profile_id` (vs inheriting focused pane). */
	new_tab_uses_default_profile: boolean;
	/** Profile ids hidden from pickers (`[profiles].omit`). */
	profile_omit?: string[];
	/** Show icons in the profile picker (`[profiles].palette_icons`). */
	palette_profile_icons?: boolean;
	/** `[profiles.selection_aliases]`. */
	profile_selection_aliases?: Record<string, string>;
	terminal_animation_speed: string;
	terminal_animation_style: string;
	terminal_window_motion: boolean;
	window_effect_mode: string;
	window_effect_opacity: number;
	window_effect_acrylic_tint: string;
	window_effect_acrylic_tint_alpha: number;
	pane_corner_radius: number;
	/** `block` | `underline` | `bar` — terminal cursor style. */
	terminal_cursor_style: string;
	/** Whether the cursor blinks. */
	terminal_cursor_blink?: boolean;
	/** `outline` | `block` | `bar` | `underline` | `none` — cursor style when unfocused. */
	terminal_cursor_inactive_style?: string;
	/** Cursor width in px when cursor_style is `bar`. */
	terminal_cursor_width?: number;
	/** Stationary delay in ms before the cursor trail follows; `0` disables. */
	terminal_cursor_trail?: number;
	/** `[fast, slow]` decay in seconds; slow is lifted to at least fast. */
	terminal_cursor_trail_decay?: number[] | [number, number];
	/** Start threshold in cells; `number` for both axes or `[x, y]`. */
	terminal_cursor_trail_start_threshold?: number | number[];
	/** CSS color override; empty/`none` follows the theme cursor color. */
	terminal_cursor_trail_color?: string;
	/** Alt+click repositions the terminal cursor to the click position. */
	terminal_alt_click_moves_cursor?: boolean;
	/** Terminal font size in px. */
	terminal_font_size?: number;
	/** Ctrl+wheel terminal font-size zoom step in px (default 0.25). */
	terminal_zoom_step?: number;
	/** Font weight for non‑bold text (CSS value). */
	terminal_font_weight?: string;
	/** Font weight for bold text (CSS value). */
	terminal_font_weight_bold?: string;
	/** Line height multiplier. */
	terminal_line_height?: number;
	/** Letter spacing in px. */
	terminal_letter_spacing?: number;
	/** Draw bold text in bright ANSI colors. */
	terminal_draw_bold_bright?: boolean;
	/** Smooth‑scroll duration in ms (0 = instant). */
	terminal_smooth_scroll_duration?: number;
	/** Normal scroll speed multiplier. */
	terminal_scroll_sensitivity?: number;
	/** Fast (Alt+wheel) scroll speed multiplier. */
	terminal_fast_scroll_sensitivity?: number;
	/** Minimum seconds a command must run before a completion toast is shown (default 5.0). */
	process_notification_threshold: number;
	/** How long the toast stays visible in ms (default 5000, min 1000, max 30000). */
	process_notification_show_for: number;
	/** Show millisecond precision in completion toasts. */
	process_notification_show_ms?: boolean;
	/** Use translucent process completion toasts. */
	process_notification_transparent?: boolean;
	/** Disable all process completion notifications. */
	process_notification_enabled?: boolean;
	/** Always hide the OS mouse cursor (overrides idle hide). */
	mouse_hidden?: boolean;
	/** Hide the OS mouse cursor after pointer inactivity. */
	mouse_hide_on_idle?: boolean;
	/** Seconds before idle hide (default 3). */
	mouse_idle_seconds?: number;
	/** Dev-only `window_toggle` global shortcut override (ignored by release builds). */
	dev_window_toggle_override?: string | null;
	/** `[editor]` split direction for ctrl+alt+click (`"v"` | `"h"`). */
	editor_split_type?: string;
	/** `[editor]` profile id for the editor split (empty → default profile). */
	editor_profile?: string;
	/** `[editor]` command template with `~path~` placeholder (empty → ctrl+alt+click disabled). */
	editor_command?: string;
};
