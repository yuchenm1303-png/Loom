from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


def test_loom_web_routes_the_gate_through_the_functional_glass_portal():
    gate = (ROOT / "desktop-react/src/components/WebAppGate.tsx").read_text(encoding="utf-8")
    portal = (ROOT / "desktop-react/src/components/WebPortal.tsx").read_text(encoding="utf-8")
    mark = (ROOT / "desktop-react/public/smirel-mark.svg").read_text(encoding="utf-8")
    # Web-only, so it loads on demand and the desktop app never fetches it.
    assert 'import("./WebPortal")' in gate
    assert "<WebPortal" in gate
    assert "function SmirelShell" not in gate
    assert "AccountDialog" not in gate
    assert 'import "./portal-base.css"' in portal
    assert 'import "./portal-modules.css"' in portal
    assert 'import "./portal-host-card.css"' in portal
    assert "loom-module-grid" in portal
    assert "loom-intro-module cards fade" in portal
    assert "loom-sidebar-module cards fade" in portal
    assert "loom-host-module loom-host-refined" in portal
    assert "loom-account-module loom-account-refined" in portal
    assert "Your Loom stays" in portal
    assert "on your computer." in portal
    assert "Download for Windows" in portal
    assert "Continue with Loom" in portal
    assert (ROOT / "desktop-react/public/smirel-logo.png").exists()
    assert "Smirel API" in mark


def test_loom_web_loads_the_canonical_listing_studio_glass_assets():
    portal = (ROOT / "desktop-react/src/components/WebPortal.tsx").read_text(encoding="utf-8")
    glue = (ROOT / "desktop-react/src/components/portal-base.css").read_text(encoding="utf-8")
    required = [
        "styles-v3.css",
        "cosmic-bright-v1.css",
        "portal-polish-v1.css",
        "portal-polish-v2.css",
        "layout-visual-restore-v1.css",
        "cursor-reference-source-v1.css",
        "session-boot-v1.css",
        "release-history-v1.css",
        "beach-wallpaper-v1.css",
        "wallpaper-ready-v1.css",
    ]
    for name in required:
        assert f"https://smirel.com/download/{name}" in portal
    # The new Loom Account form is self-contained. These legacy account sheets
    # include broad `.login-form input` / `.password-field input` rules with
    # !important background fills that paint a second rectangle inside the
    # current glass field shell, so they must stay out of the Portal load list.
    for legacy in ("portal-account-v1.css", "portal-account-v2.css"):
        assert f"https://smirel.com/download/{legacy}" not in portal
    assert "https://smirel.com/download/wallpaper-beach-blue-v1-original.png" in portal
    assert ".smirel-web-shell" not in glue
    assert "background: #06080d" not in glue
    assert 'html[data-loom-web="true"]' not in glue
    assert not (ROOT / "desktop-react/src/components/web-smirel.css").exists()
    assert not (ROOT / "desktop-react/src/web-gate.css").exists()


def test_signed_in_portal_compacts_for_short_desktop_viewports():
    modules = (ROOT / "desktop-react/src/components/portal-modules.css").read_text(encoding="utf-8")
    host = (ROOT / "desktop-react/src/components/portal-host-card.css").read_text(encoding="utf-8")
    breakpoint = "@media (min-width: 1001px) and (max-height: 980px)"
    assert breakpoint in modules
    assert breakpoint in host
    assert "grid-template-columns: repeat(3, minmax(0,1fr))" in host
    assert ".loom-identity-list { grid-template-columns: repeat(2, minmax(0,1fr));" in host
    assert ".loom-host-refined .loom-host-action { min-height: 44px; margin-top: 14px; }" in host
