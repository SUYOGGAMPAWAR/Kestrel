#!/usr/bin/env python3
import argparse
import os
import sys
import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
gi.require_version("WebKit", "6.0")
gi.require_version("Vte", "3.91")

from gi.repository import Adw, Gdk, Gio, GLib, Gtk, Pango, Vte, WebKit


def rgba(hex_color: str) -> Gdk.RGBA:
    c = Gdk.RGBA()
    c.parse(hex_color)
    return c


def make_vte_terminal(cwd: str, argv: list[str]) -> Vte.Terminal:
    term = Vte.Terminal()
    term.set_hexpand(True)
    term.set_vexpand(True)
    term.set_scrollback_lines(6000)
    term.set_font(Pango.FontDescription.from_string("JetBrains Mono 10.5"))
    term.set_margin_start(10)
    term.set_margin_end(10)
    term.set_margin_top(6)
    term.set_margin_bottom(6)

    palette = [
        rgba("#121110"), rgba("#D96B6B"), rgba("#7FB069"), rgba("#D4A359"),
        rgba("#7BA6C9"), rgba("#B48EAD"), rgba("#6DB5A8"), rgba("#D8D2C7"),
        rgba("#686259"), rgba("#E88888"), rgba("#9CC987"), rgba("#E5BC7A"),
        rgba("#99BFE0"), rgba("#C9A9C3"), rgba("#8ACDC0"), rgba("#ECE8DF"),
    ]
    term.set_colors(rgba("#ECE8DF"), rgba("#100F0E"), palette)
    term.set_color_cursor(rgba("#D4A359"))

    env_map = dict(os.environ)
    env_map["TERM"] = "xterm-256color"
    envv = [f"{k}={v}" for k, v in env_map.items()]

    pty = Vte.Pty.new_sync(Vte.PtyFlags.DEFAULT, None)
    term.set_pty(pty)

    def _on_spawn(pty_obj, res):
        try:
            ok, pid = pty_obj.spawn_finish(res)
            if ok and pid:
                term.watch_child(pid)
        except Exception as exc:
            term.feed(f"\r\n[spawn error: {exc}]\r\n".encode("utf-8"))

    pty.spawn_async(
        cwd,
        argv,
        envv,
        GLib.SpawnFlags.SEARCH_PATH,
        None,
        None,
        -1,
        None,
        _on_spawn,
    )
    return term


class KestrelWindow(Adw.ApplicationWindow):
    def __init__(self, app: Adw.Application, url: str, cwd: str, cli_argv: list[str]):
        super().__init__(application=app, title="Kestryn")
        self.set_default_size(1380, 880)
        self.url = url
        self.cwd = cwd
        self.cli_argv = cli_argv

        css = Gtk.CssProvider()
        css.load_from_data(b"""
            window, .background {
                background-color: #121110;
                color: #ECE8DF;
            }
            headerbar {
                background-color: #171614;
                border-bottom: 1px solid #2A2723;
                color: #ECE8DF;
                min-height: 42px;
                box-shadow: none;
            }
            headerbar button, headerbar togglebutton {
                background: #1F1D1A;
                border: 1px solid #2A2723;
                color: #D8D2C7;
                border-radius: 6px;
                padding: 4px 10px;
                font-size: 12px;
            }
            headerbar togglebutton:checked {
                background: #28241E;
                border-color: #D4A359;
                color: #ECE8DF;
            }
            .term-shell {
                background-color: #100F0E;
                border-left: 1px solid #2A2723;
            }
            .term-shell.dock-bottom {
                border-left: none;
                border-top: 1px solid #2A2723;
            }
            .term-toolbar {
                background-color: #171614;
                border-bottom: 1px solid #262420;
                padding: 4px 10px;
            }
            .tab-btn {
                background: transparent;
                border: 1px solid transparent;
                color: #9E978B;
                padding: 4px 10px;
                border-radius: 5px;
                font-size: 12px;
                font-weight: 500;
            }
            .tab-btn:hover {
                background: #1F1D1A;
                color: #ECE8DF;
            }
            .tab-btn.active {
                background: #23201B;
                border-color: #3B3731;
                color: #D4A359;
            }
            paned > separator {
                background-color: #2A2723;
                min-width: 1px;
                min-height: 1px;
            }
        """)
        Gtk.StyleContext.add_provider_for_display(
            Gdk.Display.get_default(), css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION
        )

        root_box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=0)
        self.set_content(root_box)

        header = Adw.HeaderBar()
        title_widget = Adw.WindowTitle(title="Kestryn", subtitle=os.path.basename(cwd) or cwd)
        header.set_title_widget(title_widget)

        self.toggle_term_btn = Gtk.ToggleButton(label="Terminal & CLI")
        self.toggle_term_btn.set_active(False)
        self.toggle_term_btn.set_tooltip_text("Toggle built-in PTY terminal & CLI (Ctrl+J)")
        header.pack_end(self.toggle_term_btn)

        reload_btn = Gtk.Button.new_from_icon_name("view-refresh-symbolic")
        reload_btn.set_tooltip_text("Reload Workspace UI")
        header.pack_start(reload_btn)

        root_box.append(header)

        self.paned = Gtk.Paned(orientation=Gtk.Orientation.HORIZONTAL)
        self.paned.set_hexpand(True)
        self.paned.set_vexpand(True)
        self.paned.set_resize_start_child(True)
        self.paned.set_resize_end_child(False)
        self.paned.set_shrink_start_child(False)
        self.paned.set_shrink_end_child(False)
        self.paned.set_position(920)
        root_box.append(self.paned)

        try:
            kestrel_dir = os.environ.get("KESTREL_HOME") or os.path.join(os.path.expanduser("~"), ".kestrel")
            data_dir = os.path.join(kestrel_dir, "webkit-data")
            cache_dir = os.path.join(kestrel_dir, "webkit-cache")
            os.makedirs(data_dir, exist_ok=True)
            os.makedirs(cache_dir, exist_ok=True)
            ns = WebKit.NetworkSession.new(data_dir, cache_dir) if hasattr(WebKit, "NetworkSession") else None
            if ns is not None:
                ns.get_cookie_manager().set_persistent_storage(
                    os.path.join(data_dir, "cookies.sqlite"),
                    WebKit.CookiePersistentStorage.SQLITE,
                )
                self.webview = WebKit.WebView(network_session=ns)
            else:
                self.webview = WebKit.WebView()
        except Exception:
            self.webview = WebKit.WebView()
        settings = self.webview.get_settings()
        settings.set_enable_developer_extras(os.environ.get("KESTREL_DEVTOOLS") == "1")
        self.webview.set_background_color(rgba("#121110"))
        self.webview.set_size_request(560, -1)
        sep = "&" if "?" in url else "?"
        self.webview.load_uri(f"{url}{sep}desktop=1")

        def _on_create(webview, navigation_action):
            req = navigation_action.get_request()
            target_uri = req.get_uri() if req else ""
            if not target_uri:
                return None
            if any(h in target_uri for h in ("accounts.google.com/", ".firebaseapp.com/", ".web.app/")):
                popup = Adw.Window(transient_for=self, modal=False, title="Sign in")
                popup.set_default_size(500, 660)
                child_wv = WebKit.WebView(related_view=webview)
                child_wv.connect("close", lambda _wv: popup.close())
                popup.set_content(child_wv)
                popup.present()
                return child_wv
            if target_uri.startswith(("http://", "https://")) and not target_uri.startswith(url):
                try:
                    Gio.AppInfo.launch_default_for_uri(target_uri, None)
                except Exception:
                    pass
            return None

        self.webview.connect("create", _on_create)
        self.paned.set_start_child(self.webview)

        reload_btn.connect("clicked", lambda _b: self.webview.reload())

        self.term_box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=0)
        self.term_box.add_css_class("term-shell")
        self.term_box.set_size_request(340, 200)

        term_bar = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=6)
        term_bar.add_css_class("term-toolbar")

        self.btn_cli_tab = Gtk.Button(label="Kestrel CLI")
        self.btn_cli_tab.add_css_class("tab-btn")
        self.btn_cli_tab.add_css_class("active")

        self.btn_shell_tab = Gtk.Button(label="Workspace Shell")
        self.btn_shell_tab.add_css_class("tab-btn")

        spacer = Gtk.Box()
        spacer.set_hexpand(True)

        copy_term_btn = Gtk.Button(label="Copy")
        copy_term_btn.add_css_class("tab-btn")
        copy_term_btn.set_tooltip_text("Copy selected terminal text (Ctrl+Shift+C)")

        paste_term_btn = Gtk.Button(label="Paste")
        paste_term_btn.add_css_class("tab-btn")
        paste_term_btn.set_tooltip_text("Paste into terminal (Ctrl+Shift+V)")

        restart_cli_btn = Gtk.Button(label="Restart CLI")
        restart_cli_btn.add_css_class("tab-btn")

        self.dock_btn = Gtk.Button(label="Dock Bottom")
        self.dock_btn.add_css_class("tab-btn")
        self.dock_btn.set_tooltip_text("Switch terminal between right-side panel and bottom panel")

        close_term_btn = Gtk.Button(label="✕")
        close_term_btn.add_css_class("tab-btn")
        close_term_btn.set_tooltip_text("Close terminal panel (Ctrl+J or Terminal & CLI button to reopen)")

        term_bar.append(self.btn_cli_tab)
        term_bar.append(self.btn_shell_tab)
        term_bar.append(spacer)
        term_bar.append(copy_term_btn)
        term_bar.append(paste_term_btn)
        term_bar.append(restart_cli_btn)
        term_bar.append(self.dock_btn)
        term_bar.append(close_term_btn)
        self.term_box.append(term_bar)

        self.term_stack = Gtk.Stack()
        self.term_stack.set_vexpand(True)
        self.term_stack.set_hexpand(True)

        self.cli_term = make_vte_terminal(cwd, cli_argv)
        shell_bin = os.environ.get("SHELL", "/bin/bash")
        self.shell_term = make_vte_terminal(cwd, [shell_bin, "-i"])

        self.term_stack.add_named(self.cli_term, "cli")
        self.term_stack.add_named(self.shell_term, "shell")
        self.term_stack.set_visible_child_name("cli")
        self.term_box.append(self.term_stack)
        self.term_box.set_visible(False)

        self.paned.set_end_child(self.term_box)

        def active_terminal() -> Vte.Terminal:
            return self.cli_term if self.term_stack.get_visible_child_name() == "cli" else self.shell_term

        def copy_terminal(_b=None):
            active_terminal().copy_clipboard_format(Vte.Format.TEXT)

        def paste_terminal(_b=None):
            active_terminal().paste_clipboard()

        copy_term_btn.connect("clicked", copy_terminal)
        paste_term_btn.connect("clicked", paste_terminal)

        def switch_tab(name: str):
            self.term_stack.set_visible_child_name(name)
            if name == "cli":
                self.btn_cli_tab.add_css_class("active")
                self.btn_shell_tab.remove_css_class("active")
                self.cli_term.grab_focus()
            else:
                self.btn_shell_tab.add_css_class("active")
                self.btn_cli_tab.remove_css_class("active")
                self.shell_term.grab_focus()

        self.btn_cli_tab.connect("clicked", lambda _b: switch_tab("cli"))
        self.btn_shell_tab.connect("clicked", lambda _b: switch_tab("shell"))

        def restart_cli(_b):
            new_cli = make_vte_terminal(self.cwd, self.cli_argv)
            old_cli = self.cli_term
            self.term_stack.remove(old_cli)
            self.cli_term = new_cli
            self.term_stack.add_named(self.cli_term, "cli")
            switch_tab("cli")

        restart_cli_btn.connect("clicked", restart_cli)

        def on_toggle_term(btn):
            visible = btn.get_active()
            self.term_box.set_visible(visible)
            if visible:
                if self.paned.get_orientation() == Gtk.Orientation.HORIZONTAL:
                    alloc_w = self.get_width() or 1380
                    pos = self.paned.get_position()
                    if pos <= 320 or pos >= alloc_w - 220:
                        self.paned.set_position(max(560, alloc_w - 430))
                else:
                    alloc_h = self.get_height() or 880
                    pos = self.paned.get_position()
                    if pos <= 240 or pos >= alloc_h - 140:
                        self.paned.set_position(max(320, alloc_h - 240))
                active_terminal().grab_focus()
            else:
                self.webview.grab_focus()

        self.toggle_term_btn.connect("toggled", on_toggle_term)
        close_term_btn.connect("clicked", lambda _b: self.toggle_term_btn.set_active(False))

        def toggle_dock(_b):
            if self.paned.get_orientation() == Gtk.Orientation.HORIZONTAL:
                self.paned.set_orientation(Gtk.Orientation.VERTICAL)
                self.paned.set_position(580)
                self.term_box.add_css_class("dock-bottom")
                self.dock_btn.set_label("Dock Right")
            else:
                self.paned.set_orientation(Gtk.Orientation.HORIZONTAL)
                alloc_w = self.get_width() or 1380
                self.paned.set_position(max(580, alloc_w - 430))
                self.term_box.remove_css_class("dock-bottom")
                self.dock_btn.set_label("Dock Bottom")

        self.dock_btn.connect("clicked", toggle_dock)

        key_ctrl = Gtk.EventControllerKey()
        key_ctrl.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)

        def on_key(_ctrl, keyval, _keycode, state):
            ctrl = bool(state & Gdk.ModifierType.CONTROL_MASK)
            shift = bool(state & Gdk.ModifierType.SHIFT_MASK)
            if ctrl and not shift and keyval in (Gdk.KEY_j, Gdk.KEY_J):
                self.toggle_term_btn.set_active(not self.toggle_term_btn.get_active())
                return True
            if ctrl and shift and keyval in (Gdk.KEY_c, Gdk.KEY_C):
                if active_terminal().has_focus():
                    copy_terminal()
                    return True
            if ctrl and shift and keyval in (Gdk.KEY_v, Gdk.KEY_V):
                if active_terminal().has_focus():
                    paste_terminal()
                    return True
            return False

        key_ctrl.connect("key-pressed", on_key)
        self.add_controller(key_ctrl)

        def on_webview_title(_wv, _pspec):
            title = self.webview.get_title() or ""
            if "[locked]" in title:
                self.term_box.set_visible(False)
                self.toggle_term_btn.set_sensitive(False)
            elif "[modal]" in title:
                self.toggle_term_btn.set_sensitive(False)
                self.term_box.set_opacity(0.22)
                self.term_box.set_sensitive(False)
            else:
                self.toggle_term_btn.set_sensitive(True)
                self.term_box.set_opacity(1.0)
                self.term_box.set_sensitive(True)
                self.term_box.set_visible(self.toggle_term_btn.get_active())

        self.webview.connect("notify::title", on_webview_title)


class KestrelDesktopApp(Adw.Application):
    def __init__(self, url: str, cwd: str, cli_argv: list[str]):
        super().__init__(application_id="dev.kestryn.Desktop", flags=Gio.ApplicationFlags.NON_UNIQUE)
        self.url = url
        self.cwd = cwd
        self.cli_argv = cli_argv

    def do_activate(self):
        Adw.StyleManager.get_default().set_color_scheme(Adw.ColorScheme.FORCE_DARK)
        display = Gdk.Display.get_default()
        if display:
            theme = Gtk.IconTheme.get_for_display(display)
            local_icons = os.path.expanduser("~/.local/share/icons")
            repo_assets = os.path.abspath(os.path.join(os.path.dirname(__file__), "../../assets"))
            for p in (local_icons, repo_assets):
                if os.path.isdir(p):
                    theme.add_search_path(p)
        Gtk.Window.set_default_icon_name("dev.kestryn.Desktop")
        win = KestrelWindow(self, self.url, self.cwd, self.cli_argv)
        win.present()


def main():
    parser = argparse.ArgumentParser(description="Kestryn Native Desktop Window")
    parser.add_argument("--url", required=True)
    parser.add_argument("--cwd", default=os.getcwd())
    parser.add_argument("--node-bin", default="node")
    parser.add_argument("--cli-script", required=True)
    args = parser.parse_args()

    cli_argv = [args.node_bin, args.cli_script, "cli"]
    app = KestrelDesktopApp(args.url, args.cwd, cli_argv)
    sys.exit(app.run(None))


if __name__ == "__main__":
    main()
