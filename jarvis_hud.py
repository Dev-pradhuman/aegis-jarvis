#!/usr/bin/env python3
"""
Aegis-JARVIS Dynamic Island HUD
3-State Morphing Bottom Notch for Hyprland using GTK4 + libadwaita + Gtk4LayerShell.
Always-visible sleeping bottom notch that morphs on mouse hover or Super+J.
"""

import os
import sys

# Ensure libgtk4-layer-shell is preloaded before libwayland (required for PyGObject Gtk4LayerShell)
if 'libgtk4-layer-shell.so' not in os.environ.get('LD_PRELOAD', ''):
    candidate = '/usr/lib/libgtk4-layer-shell.so'
    if os.path.exists(candidate):
        cur_preload = os.environ.get('LD_PRELOAD', '')
        os.environ['LD_PRELOAD'] = f"{candidate} {cur_preload}".strip()
        try:
            os.execv(sys.executable, [sys.executable] + sys.argv)
        except Exception:
            pass

import json
import uuid
import signal
import threading
from datetime import datetime
from typing import Optional, List, Dict, Any

import gi
gi.require_version('Gtk', '4.0')
gi.require_version('Adw', '1')
gi.require_version('Gdk', '4.0')
gi.require_version('Gtk4LayerShell', '1.0')
from gi.repository import Gtk, Adw, Gdk, GLib, Pango, Gtk4LayerShell

try:
    from gi.repository import GLibUnix
    signal_add = GLibUnix.signal_add
except ImportError:
    signal_add = GLib.unix_signal_add

# Import engine adapter
try:
    from engine_adapter import AntigravityACPAdapter
except ImportError:
    script_dir = os.path.dirname(os.path.abspath(__file__))
    if script_dir not in sys.path:
        sys.path.insert(0, script_dir)
    from engine_adapter import AntigravityACPAdapter

HISTORY_DIR = os.path.expanduser("~/.jarvis")
HISTORY_FILE = os.path.join(HISTORY_DIR, "history.json")

# State Definitions
STATE_SLEEPING = 0   # 210px x 32px sleeping bottom notch
STATE_AWAKE = 1      # 440px x 86px compact prompt pill
STATE_EXPANDED = 2   # 460px x 340px expanded card mode

STATE_DIMENSIONS = {
    STATE_SLEEPING: (210, 32),
    STATE_AWAKE: (440, 86),
    STATE_EXPANDED: (460, 340),
}


def load_history() -> List[Dict[str, Any]]:
    """Load session list from ~/.jarvis/history.json."""
    if not os.path.exists(HISTORY_FILE):
        return []
    try:
        with open(HISTORY_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
            if isinstance(data, list):
                return data
    except Exception as e:
        print(f"[HUD] Warning: failed to parse history.json: {e}", file=sys.stderr)
    return []


def save_history(history: List[Dict[str, Any]]) -> None:
    """Save session list to ~/.jarvis/history.json atomically."""
    os.makedirs(HISTORY_DIR, exist_ok=True)
    tmp_path = f"{HISTORY_FILE}.tmp.{os.getpid()}"
    try:
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(history, f, indent=2, ensure_ascii=False)
        os.replace(tmp_path, HISTORY_FILE)
    except Exception as e:
        print(f"[HUD] Warning: failed to save history.json: {e}", file=sys.stderr)
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass


class JarvisHUDWindow(Gtk.ApplicationWindow):
    """
    Always-Visible Sleeping Bottom Notch that morphs between 3 states:
      0. SLEEPING_NOTCH (210x32px, KeyboardMode.NONE, always visible)
      1. AWAKE_PROMPT (440x86px, KeyboardMode.ON_DEMAND / EXCLUSIVE)
      2. EXPANDED_CARD (460x340px, conversation / history stack)
    """

    def set_content(self, widget):
        """Compatibility helper mapping set_content to set_child."""
        self.set_child(widget)

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)

        self.engine = AntigravityACPAdapter()
        self.current_state = STATE_SLEEPING
        self._current_w, self._current_h = STATE_DIMENSIONS[STATE_SLEEPING]
        self._is_mouse_over = False
        self._sleep_timer_id: Optional[int] = None
        self._is_animating = False
        self._is_busy = False
        self.is_recording = False
        self.current_session: Dict[str, Any] = self._create_new_session_data()
        self.active_session_id: Optional[str] = None
        self._anim = None

        # Backward compatibility placeholders
        self.mode_label = Gtk.Label()
        self.revealer = Gtk.Revealer()

        self._setup_layer_shell()
        self._load_css()
        self._build_ui()
        self._setup_event_controllers()
        self._setup_signal_handlers()

        # Window remains always visible
        self.set_visible(True)

    @property
    def is_expanded(self) -> bool:
        """Compatibility property: True when awake or expanded."""
        return self.current_state != STATE_SLEEPING

    @is_expanded.setter
    def is_expanded(self, val: bool) -> None:
        if val and self.current_state == STATE_SLEEPING:
            self.transition_to_state(STATE_AWAKE)
        elif not val and self.current_state != STATE_SLEEPING:
            self.collapse()

    def _create_new_session_data(self) -> Dict[str, Any]:
        """Generate a fresh session dictionary conforming to schema."""
        return {
            "id": str(uuid.uuid4()),
            "antigravity_session_id": None,
            "title": "New Session",
            "updated_at": datetime.now().isoformat(),
            "engine": self.engine.engine_name,
            "messages": []
        }

    def _setup_layer_shell(self) -> None:
        """Initialize Wayland Layer-Shell Overlay anchored flush to the bottom edge."""
        Gtk4LayerShell.init_for_window(self)
        Gtk4LayerShell.set_layer(self, Gtk4LayerShell.Layer.OVERLAY)
        Gtk4LayerShell.set_namespace(self, "jarvis-island")

        # Anchor strictly to BOTTOM
        Gtk4LayerShell.set_anchor(self, Gtk4LayerShell.Edge.BOTTOM, True)
        Gtk4LayerShell.set_anchor(self, Gtk4LayerShell.Edge.TOP, False)
        Gtk4LayerShell.set_anchor(self, Gtk4LayerShell.Edge.LEFT, False)
        Gtk4LayerShell.set_anchor(self, Gtk4LayerShell.Edge.RIGHT, False)

        # Flush against the screen bottom
        Gtk4LayerShell.set_margin(self, Gtk4LayerShell.Edge.BOTTOM, 0)

        # Sleeping notch starts with no keyboard grab
        Gtk4LayerShell.set_keyboard_mode(self, Gtk4LayerShell.KeyboardMode.NONE)

    def _load_css(self) -> None:
        """Load island.css stylesheet."""
        provider = Gtk.CssProvider()
        css_paths = [
            os.path.join(os.path.dirname(os.path.abspath(__file__)), "island.css"),
            os.path.expanduser("~/.config/jarvis/island.css"),
            os.path.expanduser("~/island.css"),
            "/home/pradhuman/projects/aegis-jarvis/island.css"
        ]
        loaded = False
        for path in css_paths:
            if os.path.exists(path):
                try:
                    provider.load_from_path(path)
                    loaded = True
                    break
                except Exception as e:
                    print(f"[HUD] Error loading CSS from {path}: {e}", file=sys.stderr)

        if not loaded:
            fallback_css = """
            window { background: transparent; }
            .island-root { background-color: #050507; border-radius: 16px 16px 0 0; }
            .status-orb-18 { min-width: 18px; min-height: 18px; border-radius: 999px; background: #3b82f6; }
            """
            provider.load_from_data(fallback_css.encode("utf-8"))

        display = Gdk.Display.get_default()
        if display:
            Gtk.StyleContext.add_provider_for_display(
                display, provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION
            )

    def _build_ui(self) -> None:
        """Construct the 3-State Morphing Island hierarchy."""
        # Outer container: .island-root
        self.root_box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=0)
        self.root_box.add_css_class("island-root")
        self.root_box.add_css_class("state-sleeping")
        self.root_box.set_size_request(210, 32)
        self.set_content(self.root_box)

        # Main dynamic stack for switching between the 3 views
        self.main_stack = Gtk.Stack()
        self.main_stack.set_hhomogeneous(False)
        self.main_stack.set_vhomogeneous(False)
        self.main_stack.set_transition_type(Gtk.StackTransitionType.CROSSFADE)
        self.main_stack.set_transition_duration(140)
        self.root_box.append(self.main_stack)

        # -------------------------------------------------------------
        # STATE 0: SLEEPING NOTCH (210px x 32px)
        # -------------------------------------------------------------
        self.sleeping_box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=0)
        self.sleeping_box.add_css_class("sleeping-container")
        self.sleeping_box.set_size_request(210, 32)
        self.sleeping_box.set_valign(Gtk.Align.CENTER)

        # Left indicator stack (dots vs active orb)
        self.sleeping_left_stack = Gtk.Stack()
        self.sleeping_left_stack.set_transition_type(Gtk.StackTransitionType.CROSSFADE)
        self.sleeping_left_stack.set_transition_duration(120)

        self.notch_dots = Gtk.Label(label="•••")
        self.notch_dots.add_css_class("notch-dots")
        self.notch_dots.set_valign(Gtk.Align.CENTER)
        self.sleeping_left_stack.add_named(self.notch_dots, "dots")

        self.sleeping_orb = Gtk.Box()
        self.sleeping_orb.add_css_class("status-orb-16")
        self.sleeping_orb.set_size_request(16, 16)
        self.sleeping_orb.set_valign(Gtk.Align.CENTER)
        self.sleeping_left_stack.add_named(self.sleeping_orb, "orb")

        self.sleeping_left_stack.set_visible_child_name("dots")
        self.sleeping_box.append(self.sleeping_left_stack)

        # Hexpan spacer
        spacer_sleeping = Gtk.Box()
        spacer_sleeping.set_hexpand(True)
        self.sleeping_box.append(spacer_sleeping)

        # Right subtle status dot (6px)
        self.status_dot = Gtk.Box()
        self.status_dot.add_css_class("status-dot")
        self.status_dot.set_size_request(6, 6)
        self.status_dot.set_valign(Gtk.Align.CENTER)
        self.sleeping_box.append(self.status_dot)

        self.main_stack.add_named(self.sleeping_box, "sleeping")

        # -------------------------------------------------------------
        # STATE 1: AWAKE PROMPT (440px x 86px)
        # -------------------------------------------------------------
        self.awake_box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=4)
        self.awake_box.add_css_class("awake-container")
        self.awake_box.set_size_request(440, 86)

        # Top row: 18px glossy sky-blue orb on left, ghost action icons on right
        self.awake_header = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=0)
        self.awake_header.add_css_class("awake-header")

        self.awake_orb = Gtk.Box()
        self.awake_orb.add_css_class("status-orb-18")
        self.awake_orb.set_size_request(18, 18)
        self.awake_orb.set_valign(Gtk.Align.CENTER)
        self.awake_header.append(self.awake_orb)

        spacer_awake = Gtk.Box()
        spacer_awake.set_hexpand(True)
        self.awake_header.append(spacer_awake)

        actions_awake = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=2)

        # History Button (Ctrl+H)
        self.btn_history = Gtk.Button.new_from_icon_name("document-open-recent-symbolic")
        self.btn_history.add_css_class("ghost-btn")
        self.btn_history.set_tooltip_text("Past Sessions (Ctrl+H)")
        self.btn_history.connect("clicked", self._on_history_clicked)
        actions_awake.append(self.btn_history)

        # Voice Mic Button (Ctrl+M)
        self.btn_mic = Gtk.Button.new_from_icon_name("audio-input-microphone-symbolic")
        self.btn_mic.add_css_class("ghost-btn")
        self.btn_mic.set_tooltip_text("Voice Input (Ctrl+M)")
        self.btn_mic.connect("clicked", self._on_mic_clicked)
        actions_awake.append(self.btn_mic)

        # Close Button (✕)
        self.btn_close = Gtk.Button.new_from_icon_name("window-close-symbolic")
        self.btn_close.add_css_class("ghost-btn")
        self.btn_close.set_tooltip_text("Collapse to Notch (Esc)")
        self.btn_close.connect("clicked", lambda b: self.collapse())
        actions_awake.append(self.btn_close)

        self.awake_header.append(actions_awake)
        self.awake_box.append(self.awake_header)

        # Bottom row: Borderless entry with keycap badge placeholder overlay
        self.input_box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=6)
        self.input_box.add_css_class("input-row")

        self.overlay_entry = Gtk.Overlay()
        self.overlay_entry.set_hexpand(True)

        self.input_entry = Gtk.Entry()
        self.input_entry.add_css_class("island-input")
        self.input_entry.set_hexpand(True)
        self.input_entry.set_placeholder_text("")
        self.input_entry.connect("activate", self._on_awake_entry_activate)
        self.input_entry.connect("changed", self._on_awake_entry_changed)
        self.overlay_entry.set_child(self.input_entry)

        # Keycap badge placeholder overlay: "Type or hold [Super+J] to speak"
        self.placeholder_box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=4)
        self.placeholder_box.add_css_class("placeholder-overlay")
        self.placeholder_box.set_can_target(False)
        self.placeholder_box.set_valign(Gtk.Align.CENTER)

        lbl_p1 = Gtk.Label(label="Type or hold ")
        lbl_p1.add_css_class("placeholder-text")
        self.placeholder_box.append(lbl_p1)

        badge = Gtk.Label(label="Super+J")
        badge.add_css_class("keycap-badge")
        self.placeholder_box.append(badge)

        lbl_p2 = Gtk.Label(label=" to speak")
        lbl_p2.add_css_class("placeholder-text")
        self.placeholder_box.append(lbl_p2)

        self.overlay_entry.add_overlay(self.placeholder_box)
        self.input_box.append(self.overlay_entry)

        # Send pill for awake row
        self.btn_send = Gtk.Button(label="Send")
        self.btn_send.add_css_class("send-pill")
        self.btn_send.set_valign(Gtk.Align.CENTER)
        self.btn_send.set_visible(False)
        self.btn_send.connect("clicked", self._on_awake_entry_activate)
        self.input_box.append(self.btn_send)

        self.awake_box.append(self.input_box)
        self.main_stack.add_named(self.awake_box, "awake")

        # -------------------------------------------------------------
        # STATE 2: EXPANDED CARD (460px x 340px)
        # -------------------------------------------------------------
        self.expanded_box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
        self.expanded_box.add_css_class("expanded-container")
        self.expanded_box.set_size_request(460, 340)

        # Header row: prompt title on left, chevron and close on right
        self.expanded_header = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=6)

        self.header_prompt_label = Gtk.Label(label="JARVIS Active", xalign=0)
        self.header_prompt_label.add_css_class("expanded-prompt-title")
        self.header_prompt_label.set_ellipsize(Pango.EllipsizeMode.END)
        self.header_prompt_label.set_hexpand(True)
        self.expanded_header.append(self.header_prompt_label)

        # Header action buttons
        expanded_actions = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=2)

        self.btn_history_expanded = Gtk.Button.new_from_icon_name("document-open-recent-symbolic")
        self.btn_history_expanded.add_css_class("ghost-btn")
        self.btn_history_expanded.set_tooltip_text("Past Sessions (Ctrl+H)")
        self.btn_history_expanded.connect("clicked", self._on_history_clicked)
        expanded_actions.append(self.btn_history_expanded)

        self.btn_collapse_expanded = Gtk.Button.new_from_icon_name("pan-down-symbolic")
        self.btn_collapse_expanded.add_css_class("ghost-btn")
        self.btn_collapse_expanded.set_tooltip_text("Collapse (Esc)")
        self.btn_collapse_expanded.connect("clicked", lambda b: self.collapse())
        expanded_actions.append(self.btn_collapse_expanded)

        self.btn_close_expanded = Gtk.Button.new_from_icon_name("window-close-symbolic")
        self.btn_close_expanded.add_css_class("ghost-btn")
        self.btn_close_expanded.set_tooltip_text("Collapse to Notch")
        self.btn_close_expanded.connect("clicked", lambda b: self.collapse())
        expanded_actions.append(self.btn_close_expanded)

        self.expanded_header.append(expanded_actions)
        self.expanded_box.append(self.expanded_header)

        # Status badge pill row below prompt: e.g. "● Working ⌄" or "● Ready ⌄"
        self.status_badge_box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=4)
        self.status_badge_box.add_css_class("status-badge-pill")
        self.status_badge_box.add_css_class("ready")
        self.status_badge_box.set_halign(Gtk.Align.START)

        self.status_badge_dot = Gtk.Box()
        self.status_badge_dot.add_css_class("status-badge-dot")
        self.status_badge_dot.set_size_request(6, 6)
        self.status_badge_dot.set_valign(Gtk.Align.CENTER)
        self.status_badge_box.append(self.status_badge_dot)

        self.status_badge_lbl = Gtk.Label(label="● Ready ⌄")
        self.status_badge_box.append(self.status_badge_lbl)
        self.expanded_box.append(self.status_badge_box)

        # Middle scrollable stack (chat_view vs history_view)
        self.stack = Gtk.Stack()
        self.stack.set_transition_type(Gtk.StackTransitionType.SLIDE_UP_DOWN)
        self.stack.set_transition_duration(180)

        # Page 1: chat_view
        self.chat_scroll = Gtk.ScrolledWindow()
        self.chat_scroll.add_css_class("chat-scroll")
        self.chat_scroll.set_policy(Gtk.PolicyType.NEVER, Gtk.PolicyType.AUTOMATIC)
        self.chat_scroll.set_min_content_height(120)
        self.chat_scroll.set_max_content_height(180)
        self.chat_listbox = Gtk.ListBox()
        self.chat_listbox.add_css_class("chat-list")
        self.chat_listbox.set_selection_mode(Gtk.SelectionMode.NONE)
        self.chat_scroll.set_child(self.chat_listbox)
        self.stack.add_named(self.chat_scroll, "chat_view")

        # Page 2: history_view
        self.history_scroll = Gtk.ScrolledWindow()
        self.history_scroll.add_css_class("history-scroll")
        self.history_scroll.set_policy(Gtk.PolicyType.NEVER, Gtk.PolicyType.AUTOMATIC)
        self.history_scroll.set_min_content_height(120)
        self.history_scroll.set_max_content_height(180)
        self.history_listbox = Gtk.ListBox()
        self.history_listbox.add_css_class("history-list")
        self.history_listbox.set_selection_mode(Gtk.SelectionMode.SINGLE)
        self.history_listbox.connect("row-activated", self._on_history_row_activated)
        self.history_scroll.set_child(self.history_listbox)
        self.stack.add_named(self.history_scroll, "history_view")

        self.stack.set_visible_child_name("chat_view")
        self.expanded_box.append(self.stack)

        # Bottom inner draft box (#141518, 14px radius) with green paper-plane send button
        self.draft_box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8)
        self.draft_box.add_css_class("draft-box")

        self.draft_entry = Gtk.Entry()
        self.draft_entry.add_css_class("draft-input")
        self.draft_entry.set_hexpand(True)
        self.draft_entry.set_placeholder_text("Type another task...")
        self.draft_entry.connect("activate", self._on_draft_entry_activate)
        self.draft_box.append(self.draft_entry)

        self.btn_send_green = Gtk.Button.new_from_icon_name("mail-send-symbolic")
        self.btn_send_green.add_css_class("send-btn-green")
        self.btn_send_green.set_size_request(28, 28)
        self.btn_send_green.set_valign(Gtk.Align.CENTER)
        self.btn_send_green.connect("clicked", self._on_draft_entry_activate)
        self.draft_box.append(self.btn_send_green)

        self.expanded_box.append(self.draft_box)
        self.main_stack.add_named(self.expanded_box, "expanded")

        # Start in sleeping notch state
        self.main_stack.set_visible_child_name("sleeping")

    def _setup_event_controllers(self) -> None:
        """Register mouse hover and global keyboard shortcuts."""
        # 1. Mouse motion controller for automatic hover-awake and leave-sleep
        motion_ctrl = Gtk.EventControllerMotion.new()
        motion_ctrl.connect("enter", self._on_mouse_enter)
        motion_ctrl.connect("leave", self._on_mouse_leave)
        self.add_controller(motion_ctrl)

        # 2. Keyboard shortcut controller
        key_ctrl = Gtk.EventControllerKey.new()
        key_ctrl.connect("key-pressed", self._on_key_pressed)
        self.add_controller(key_ctrl)

    def _setup_signal_handlers(self) -> None:
        """Listen to SIGUSR1 and SIGUSR2 via GLib Unix signal source."""
        signal_add(GLib.PRIORITY_DEFAULT, signal.SIGUSR1, self._on_sigusr1)
        signal_add(GLib.PRIORITY_DEFAULT, signal.SIGUSR2, self._on_sigusr2)

    # -------------------------------------------------------------
    # State Management & Smooth Morphing Animations
    # -------------------------------------------------------------
    def transition_to_state(self, new_state: int, keyboard_mode=None) -> None:
        """Smoothly morph between STATE_SLEEPING, STATE_AWAKE, and STATE_EXPANDED."""
        if new_state == self.current_state and not self._is_animating:
            if keyboard_mode is not None:
                Gtk4LayerShell.set_keyboard_mode(self, keyboard_mode)
            return

        self.current_state = new_state

        # Update keyboard grab
        if keyboard_mode is not None:
            Gtk4LayerShell.set_keyboard_mode(self, keyboard_mode)
        else:
            if new_state == STATE_SLEEPING:
                Gtk4LayerShell.set_keyboard_mode(self, Gtk4LayerShell.KeyboardMode.NONE)
            elif new_state == STATE_AWAKE:
                Gtk4LayerShell.set_keyboard_mode(self, Gtk4LayerShell.KeyboardMode.EXCLUSIVE)
            elif new_state == STATE_EXPANDED:
                Gtk4LayerShell.set_keyboard_mode(self, Gtk4LayerShell.KeyboardMode.EXCLUSIVE)

        # Update CSS styling classes
        for cls in ("state-sleeping", "state-awake", "state-expanded"):
            self.root_box.remove_css_class(cls)

        if new_state == STATE_SLEEPING:
            self.root_box.add_css_class("state-sleeping")
            self.main_stack.set_visible_child_name("sleeping")
        elif new_state == STATE_AWAKE:
            self.root_box.add_css_class("state-awake")
            self.main_stack.set_visible_child_name("awake")
        elif new_state == STATE_EXPANDED:
            self.root_box.add_css_class("state-expanded")
            self.main_stack.set_visible_child_name("expanded")

        # Animate dimensions using Adw.TimedAnimation (220ms, EASE_OUT_CUBIC)
        target_w, target_h = STATE_DIMENSIONS[new_state]
        self._animate_to_size(target_w, target_h)

    def _animate_to_size(self, target_w: int, target_h: int) -> None:
        """Interpolate size request over 220ms using Adw.TimedAnimation."""
        start_w = self._current_w
        start_h = self._current_h

        # Immediately update requested size for deterministic layout in test environments
        self.root_box.set_size_request(target_w, target_h)
        self.set_default_size(target_w, target_h)
        self.queue_resize()

        if start_w == target_w and start_h == target_h:
            return

        def on_step(value):
            cur_w = int(start_w + (target_w - start_w) * value)
            cur_h = int(start_h + (target_h - start_h) * value)
            self.root_box.set_size_request(cur_w, cur_h)
            self.set_default_size(cur_w, cur_h)
            self.queue_resize()
            self._current_w = cur_w
            self._current_h = cur_h

        def on_done():
            self.root_box.set_size_request(target_w, target_h)
            self.set_default_size(target_w, target_h)
            self.queue_resize()
            self._current_w = target_w
            self._current_h = target_h
            self._is_animating = False

        self._is_animating = True
        target = Adw.CallbackAnimationTarget.new(on_step)
        self._anim = Adw.TimedAnimation.new(self, 0.0, 1.0, 220, target)
        self._anim.set_easing(Adw.Easing.EASE_OUT_CUBIC)
        GLib.timeout_add(230, lambda: (on_done(), False)[1])
        self._anim.play()

    def expand(self) -> None:
        """Expand to AWAKE_PROMPT with exclusive keyboard focus."""
        self.set_visible(True)
        self.transition_to_state(STATE_AWAKE, Gtk4LayerShell.KeyboardMode.EXCLUSIVE)
        self.input_entry.grab_focus()

    def collapse(self) -> None:
        """Morph back to SLEEPING_NOTCH without hiding the window."""
        if self.is_recording:
            self.stop_voice_recording()
        self.transition_to_state(STATE_SLEEPING, Gtk4LayerShell.KeyboardMode.NONE)

    # -------------------------------------------------------------
    # Event Handlers: Hover, Keyboard, Signals
    # -------------------------------------------------------------
    def _on_mouse_enter(self, controller, x, y) -> None:
        """Cursor enters notch -> wake up with ON_DEMAND keyboard mode."""
        self._is_mouse_over = True
        if self._sleep_timer_id:
            GLib.source_remove(self._sleep_timer_id)
            self._sleep_timer_id = None

        if self.current_state == STATE_SLEEPING:
            self.transition_to_state(STATE_AWAKE, Gtk4LayerShell.KeyboardMode.ON_DEMAND)
            self.input_entry.grab_focus()

    def _on_mouse_leave(self, controller) -> None:
        """Cursor leaves island -> wait 350ms to auto-sleep if empty."""
        self._is_mouse_over = False
        if self.current_state == STATE_AWAKE:
            has_text = bool(self.input_entry.get_text().strip())
            if not has_text and not self.is_recording and not self._is_busy:
                if self._sleep_timer_id:
                    GLib.source_remove(self._sleep_timer_id)
                self._sleep_timer_id = GLib.timeout_add(350, self._check_and_sleep)

    def _check_and_sleep(self) -> bool:
        """Callback for 350ms leave timer."""
        self._sleep_timer_id = None
        if not self._is_mouse_over and self.current_state == STATE_AWAKE:
            has_text = bool(self.input_entry.get_text().strip())
            if not has_text and not self.is_recording and not self._is_busy:
                self.collapse()
        return False

    def _on_key_pressed(self, controller, keyval, keycode, state) -> bool:
        """Handle keyboard accelerators."""
        if keyval == Gdk.KEY_Escape:
            if self.current_state == STATE_EXPANDED and self.stack.get_visible_child_name() == "history_view":
                self.stack.set_visible_child_name("chat_view")
                self.draft_entry.grab_focus()
                return True
            self.collapse()
            return True

        is_ctrl = bool(state & Gdk.ModifierType.CONTROL_MASK)
        if is_ctrl:
            if keyval in (Gdk.KEY_h, Gdk.KEY_H):
                self._on_history_clicked(None)
                return True
            elif keyval in (Gdk.KEY_n, Gdk.KEY_N):
                self._on_new_chat_clicked(None)
                return True
            elif keyval in (Gdk.KEY_m, Gdk.KEY_M):
                self._on_mic_clicked(None)
                return True

        return False

    def _on_sigusr1(self, *args) -> bool:
        """SIGUSR1: Super+J toggle handler."""
        if self.current_state == STATE_SLEEPING:
            self.transition_to_state(STATE_AWAKE, Gtk4LayerShell.KeyboardMode.EXCLUSIVE)
            self.input_entry.grab_focus()
        else:
            self.collapse()
        return GLib.SOURCE_CONTINUE

    def _on_sigusr2(self, *args) -> bool:
        """SIGUSR2: Wake and trigger voice recording immediately."""
        self.transition_to_state(STATE_AWAKE, Gtk4LayerShell.KeyboardMode.EXCLUSIVE)
        self.start_voice_recording()
        return GLib.SOURCE_CONTINUE

    def _on_awake_entry_changed(self, entry) -> None:
        """Toggle placeholder overlay and send pill visibility."""
        has_text = bool(entry.get_text().strip())
        self.placeholder_box.set_visible(not has_text)
        self.btn_send.set_visible(has_text)

    def _on_awake_entry_activate(self, widget) -> None:
        """Submit prompt from awake input row."""
        text = self.input_entry.get_text().strip()
        if text:
            self.input_entry.set_text("")
            self.placeholder_box.set_visible(True)
            self.btn_send.set_visible(False)
            self._submit_prompt(text)

    def _on_draft_entry_activate(self, widget) -> None:
        """Submit follow-up prompt from expanded draft box."""
        text = self.draft_entry.get_text().strip()
        if text:
            self.draft_entry.set_text("")
            self._submit_prompt(text)

    # -------------------------------------------------------------
    # Prompt Inference & Conversation Pipeline
    # -------------------------------------------------------------
    def _submit_prompt(self, text: str) -> None:
        """Process user message and transition to STATE_EXPANDED."""
        self._is_busy = True
        self.header_prompt_label.set_text(text)
        self._set_status_badge(working=True, label="● Working ⌄")
        self.sleeping_left_stack.set_visible_child_name("orb")

        # Transition to expanded state
        self.transition_to_state(STATE_EXPANDED, Gtk4LayerShell.KeyboardMode.EXCLUSIVE)
        self.stack.set_visible_child_name("chat_view")

        # Append user bubble
        self._append_user_bubble(text)

        # Record in current session
        self.current_session["messages"].append({"role": "user", "text": text})
        if self.current_session["title"] == "New Session":
            self.current_session["title"] = text[:36] + ("..." if len(text) > 36 else "")

        self.input_entry.set_sensitive(False)
        self.draft_entry.set_sensitive(False)

        # Worker thread for inference
        threading.Thread(
            target=self._worker_send_prompt,
            args=(text, self.active_session_id),
            daemon=True
        ).start()

    def _worker_send_prompt(self, prompt: str, session_id: Optional[str]) -> None:
        """Background thread worker for model inference."""
        res = self.engine.send_prompt(prompt, session_id=session_id)
        GLib.idle_add(self._on_prompt_reply, res)

    def _on_prompt_reply(self, response_data: Dict[str, Any]) -> bool:
        """Handle LLM reply on main GTK loop."""
        self._is_busy = False
        self.input_entry.set_sensitive(True)
        self.draft_entry.set_sensitive(True)
        self.draft_entry.grab_focus()

        self._set_status_badge(working=False, label="● Ready ⌄")
        self.sleeping_left_stack.set_visible_child_name("dots")

        reply_text = response_data.get("text", "Processed.")
        antigravity_id = response_data.get("antigravity_session_id")
        action_req = response_data.get("action_required")

        if antigravity_id:
            self.active_session_id = antigravity_id
            self.current_session["antigravity_session_id"] = antigravity_id

        self.current_session["updated_at"] = datetime.now().isoformat()
        self.current_session["messages"].append({"role": "assistant", "text": reply_text})

        # Append assistant bubble
        self._append_assistant_bubble(reply_text)

        # If action requires approval, append Action Card
        if action_req:
            self._append_action_card(action_req)

        self._save_active_session_if_needed()
        self._scroll_chat_to_bottom()
        return False

    def _set_status_badge(self, working: bool, label: str) -> None:
        """Update status badge pill styling and label."""
        self.status_badge_box.remove_css_class("working")
        self.status_badge_box.remove_css_class("ready")
        if working:
            self.status_badge_box.add_css_class("working")
        else:
            self.status_badge_box.add_css_class("ready")
        self.status_badge_lbl.set_label(label)

    def _append_user_bubble(self, text: str) -> None:
        """Render a right-aligned user bubble."""
        row = Gtk.ListBoxRow()
        row.add_css_class("chat-row")

        box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL)
        box.set_halign(Gtk.Align.END)

        lbl = Gtk.Label(label=text, wrap=True, xalign=0)
        lbl.add_css_class("user-bubble")
        lbl.set_max_width_chars(38)

        box.append(lbl)
        row.set_child(box)
        self.chat_listbox.append(row)
        self._scroll_chat_to_bottom()

    def _append_assistant_bubble(self, text: str) -> None:
        """Render a left-aligned assistant bubble."""
        row = Gtk.ListBoxRow()
        row.add_css_class("chat-row")

        box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL)
        box.set_halign(Gtk.Align.START)

        lbl = Gtk.Label(label=text, wrap=True, xalign=0)
        lbl.add_css_class("assistant-bubble")
        lbl.set_max_width_chars(44)

        box.append(lbl)
        row.set_child(box)
        self.chat_listbox.append(row)
        self._scroll_chat_to_bottom()

    def _append_action_card(self, action_data: Dict[str, Any]) -> None:
        """Render an inline Action/Approval Card with command preview & confirm button."""
        action_id = action_data.get("id", str(uuid.uuid4()))
        title = action_data.get("title", "Command Execution Confirmation")
        command = action_data.get("command", "")

        row = Gtk.ListBoxRow()
        row.add_css_class("chat-row")

        card_box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
        card_box.add_css_class("action-card")

        title_label = Gtk.Label(label=f"⚠️  {title}", xalign=0)
        title_label.add_css_class("action-title")
        card_box.append(title_label)

        tv = Gtk.TextView()
        tv.add_css_class("action-code-view")
        tv.set_editable(True)
        tv.set_wrap_mode(Gtk.WrapMode.CHAR)
        tv.get_buffer().set_text(command)
        card_box.append(tv)

        btn_box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8)
        confirm_btn = Gtk.Button(label="Confirm")
        confirm_btn.add_css_class("confirm-btn")

        cancel_btn = Gtk.Button(label="Cancel ✕")
        cancel_btn.add_css_class("cancel-btn")

        btn_box.append(confirm_btn)
        btn_box.append(cancel_btn)
        card_box.append(btn_box)

        def on_confirm_clicked(btn):
            buf = tv.get_buffer()
            mod_cmd = buf.get_text(buf.get_start_iter(), buf.get_end_iter(), True).strip()
            confirm_btn.set_sensitive(False)
            cancel_btn.set_sensitive(False)
            title_label.set_label("⚡ Executing...")

            def worker():
                exec_res = self.engine.confirm_action(action_id, mod_cmd)
                GLib.idle_add(on_confirm_done, exec_res)

            def on_confirm_done(res):
                out = res.get("output", "Execution finished.")
                title_label.set_label(f"✓ Confirmed: {out[:50]}")
                self.current_session["messages"].append({
                    "role": "tool",
                    "text": f"Executed: {mod_cmd}\nOutput: {out}"
                })
                self._save_active_session_if_needed()
                return False

            threading.Thread(target=worker, daemon=True).start()

        def on_cancel_clicked(btn):
            confirm_btn.set_sensitive(False)
            cancel_btn.set_sensitive(False)
            title_label.set_label("✕ Action Rejected")
            self.engine.reject_action(action_id)
            self.current_session["messages"].append({
                "role": "tool",
                "text": f"Rejected execution: {command}"
            })
            self._save_active_session_if_needed()

        confirm_btn.connect("clicked", on_confirm_clicked)
        cancel_btn.connect("clicked", on_cancel_clicked)

        row.set_child(card_box)
        self.chat_listbox.append(row)
        self._scroll_chat_to_bottom()

    def _scroll_chat_to_bottom(self) -> None:
        """Scroll chat ScrolledWindow to bottom."""
        def scroll():
            adj = self.chat_scroll.get_vadjustment()
            if adj:
                adj.set_value(adj.get_upper() - adj.get_page_size())
            return False
        GLib.timeout_add(50, scroll)

    # -------------------------------------------------------------
    # Voice Input
    # -------------------------------------------------------------
    def _on_mic_clicked(self, button) -> None:
        """Toggle voice recording."""
        if self.is_recording:
            self.stop_voice_recording()
        else:
            self.start_voice_recording()

    def start_voice_recording(self) -> None:
        """Trigger voice recording pipeline."""
        self.is_recording = True
        self.btn_mic.add_css_class("ghost-mic-recording")
        self.sleeping_left_stack.set_visible_child_name("orb")
        self.engine.start_voice_recording()

    def stop_voice_recording(self) -> None:
        """Stop voice recording and inject transcription."""
        self.is_recording = False
        self.btn_mic.remove_css_class("ghost-mic-recording")
        if not self._is_busy:
            self.sleeping_left_stack.set_visible_child_name("dots")
        transcription = self.engine.stop_voice_recording()
        if transcription:
            self.input_entry.set_text(transcription)
            self.placeholder_box.set_visible(False)
            self.btn_send.set_visible(True)
            self.input_entry.grab_focus()

    # -------------------------------------------------------------
    # History Sessions
    # -------------------------------------------------------------
    def _on_history_clicked(self, button) -> None:
        """Toggle past sessions view inside expanded card."""
        if self.current_state != STATE_EXPANDED:
            self.transition_to_state(STATE_EXPANDED, Gtk4LayerShell.KeyboardMode.EXCLUSIVE)

        if self.stack.get_visible_child_name() == "history_view":
            self.stack.set_visible_child_name("chat_view")
            self.draft_entry.grab_focus()
        else:
            self._populate_history_view()
            self.stack.set_visible_child_name("history_view")

    def _on_new_chat_clicked(self, button) -> None:
        """Create a new session and reset chat bubbles."""
        self._save_active_session_if_needed()
        self.current_session = self._create_new_session_data()
        self.active_session_id = None

        while row := self.chat_listbox.get_first_child():
            self.chat_listbox.remove(row)

        self.header_prompt_label.set_text("New Session")
        self.input_entry.set_text("")
        self.placeholder_box.set_visible(True)
        self.btn_send.set_visible(False)
        self.draft_entry.set_text("")
        self.stack.set_visible_child_name("chat_view")
        self.transition_to_state(STATE_AWAKE)
        self.input_entry.grab_focus()

    def _populate_history_view(self) -> None:
        """Populate the history ListBox with past sessions."""
        while row := self.history_listbox.get_first_child():
            self.history_listbox.remove(row)

        sessions = load_history()
        if not sessions:
            empty_row = Gtk.ListBoxRow()
            lbl = Gtk.Label(label="No past sessions found.", xalign=0.5)
            lbl.add_css_class("history-meta")
            empty_row.set_child(lbl)
            self.history_listbox.append(empty_row)
            return

        for sess in sessions:
            row = Gtk.ListBoxRow()
            row.add_css_class("history-row")
            row.session_data = sess

            vbox = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=3)

            title_text = sess.get("title") or "Untitled Session"
            title_lbl = Gtk.Label(label=title_text, xalign=0)
            title_lbl.add_css_class("history-title")
            vbox.append(title_lbl)

            meta_box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8)

            raw_time = sess.get("updated_at", "")
            try:
                dt = datetime.fromisoformat(raw_time)
                fmt_time = dt.strftime("%b %d, %H:%M")
            except Exception:
                fmt_time = raw_time[:16] if raw_time else "Recent"

            time_lbl = Gtk.Label(label=fmt_time, xalign=0)
            time_lbl.add_css_class("history-meta")
            meta_box.append(time_lbl)

            engine_badge = Gtk.Label(label=sess.get("engine", "Antigravity ACP"))
            engine_badge.add_css_class("engine-badge")
            meta_box.append(engine_badge)

            msg_count = len(sess.get("messages", []))
            count_lbl = Gtk.Label(label=f"{msg_count} turns", xalign=0)
            count_lbl.add_css_class("history-meta")
            meta_box.append(count_lbl)

            vbox.append(meta_box)
            row.set_child(vbox)
            self.history_listbox.append(row)

    def _on_history_row_activated(self, listbox, row) -> None:
        """Load selected session into chat_view."""
        sess = getattr(row, "session_data", None)
        if not sess:
            return

        self._save_active_session_if_needed()
        self.current_session = sess
        target_sid = sess.get("antigravity_session_id") or sess.get("id")
        self.active_session_id = target_sid

        if target_sid:
            self.engine.resume_session(target_sid)

        while child := self.chat_listbox.get_first_child():
            self.chat_listbox.remove(child)

        messages = sess.get("messages", [])
        for m in messages:
            role = m.get("role")
            text = m.get("text", "")
            if role == "user":
                self._append_user_bubble(text)
            elif role == "assistant":
                self._append_assistant_bubble(text)
            elif role == "tool":
                self._append_assistant_bubble(f"⚙️ {text}")

        self.header_prompt_label.set_text(sess.get("title", "Session History"))
        self.stack.set_visible_child_name("chat_view")
        self.draft_entry.grab_focus()

    def _save_active_session_if_needed(self) -> None:
        """Persist current session to history.json."""
        if not self.current_session.get("messages"):
            return

        sessions = load_history()
        idx = -1
        for i, s in enumerate(sessions):
            if s.get("id") == self.current_session.get("id"):
                idx = i
                break

        if idx >= 0:
            sessions[idx] = self.current_session
        else:
            sessions.insert(0, self.current_session)

        save_history(sessions)


class JarvisHUDApp(Adw.Application):
    """Main Adwaita application container."""

    def __init__(self):
        super().__init__(
            application_id="org.aegis.jarvis.hud",
            flags=0
        )
        self.window: Optional[JarvisHUDWindow] = None

    def do_activate(self):
        if not self.window:
            self.window = JarvisHUDWindow(application=self)
        self.window.present()


def main():
    """Application entry point."""
    app = JarvisHUDApp()
    return app.run(sys.argv)


if __name__ == "__main__":
    sys.exit(main())
