"""The certificate setup page (``/setup``) and QR codes.

The page is one self-contained HTML document: no scripts, no outside requests. It is what
a phone sees on the plain-HTTP listener before it trusts the karaoke computer.
"""
from __future__ import annotations

import re
from html import escape

import segno

_SVG_TAG = re.compile(r"<svg\b([^>]*)>")


def qr_svg(text: str, *, scale: int = 4, border: int = 4) -> str:
    """An inline SVG QR code: dark modules on a white background (so it scans on a dark
    page too), with both a fixed size and a ``viewBox`` so CSS may resize it."""
    code = segno.make(text, error="m")
    svg = code.svg_inline(scale=scale, border=border, dark="#000000", light="#ffffff")
    width, height = code.symbol_size(scale=scale, border=border)

    def with_view_box(match: re.Match[str]) -> str:
        attributes = match.group(1)
        if "viewBox" in attributes:
            return match.group(0)
        if "width=" not in attributes:
            attributes += f' width="{width}" height="{height}"'
        if "xmlns=" not in attributes:  # needed when a page uses the code as an image instead of inline
            attributes = ' xmlns="http://www.w3.org/2000/svg"' + attributes
        return f'<svg{attributes} viewBox="0 0 {width} {height}" role="img" aria-label="QR code">'

    return _SVG_TAG.sub(with_view_box, svg, count=1)


def detect_platform(user_agent: str) -> tuple[str, bool]:
    """``(platform, in_wrong_browser)``: platform is "ios", "android" or "other"."""
    ua = user_agent or ""
    if re.search(r"iPhone|iPad|iPod", ua):
        wrong = bool(re.search(r"CriOS|FxiOS|EdgiOS|OPiOS|FBAN|FBAV|Instagram|Line/|GSA/|Snapchat|TikTok", ua))
        return "ios", wrong
    if "Android" in ua:
        wrong = bool(re.search(r"FBAN|FBAV|Instagram|Line/|Snapchat|TikTok|Firefox", ua))
        return "android", wrong
    return "other", False


_CSS = """
:root { color-scheme: light dark; --accent: #c2185b; --line: #8884; --soft: #8882; }
* { box-sizing: border-box; }
body { margin: 0; font: 17px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: 40rem; margin: 0 auto; padding: 1rem 1rem 3rem; }
h1 { font-size: 1.6rem; line-height: 1.2; margin: 1rem 0 .5rem; }
h2 { font-size: 1.2rem; margin: 0; }
p { margin: .6rem 0; }
ol { padding-left: 1.4rem; margin: .6rem 0; }
li { margin: .55rem 0; }
.note, details { border: 1px solid var(--line); border-radius: .75rem; padding: .8rem 1rem; margin: 1rem 0; }
.note { background: var(--soft); }
.warn { border-color: #e65100; }
summary { cursor: pointer; padding: .2rem 0; }
summary h2 { display: inline; }
.button { display: inline-block; margin: .3rem 0; padding: .7rem 1.1rem; border-radius: .6rem; background: var(--accent);
  color: #fff; font-weight: 600; text-decoration: none; }
.path { font-weight: 600; }
.small { font-size: .9rem; opacity: .85; }
.qr { background: #fff; display: inline-block; padding: .4rem; border-radius: .5rem; line-height: 0; }
.qr svg { width: 11rem; height: 11rem; max-width: 100%; }
code { word-break: break-all; }
"""


def render_setup_page(
    *,
    ca_name: str,
    lan_ip: str,
    https_port: int,
    join_url: str | None,
    join_qr: str | None,
    user_agent: str = "",
    secure: bool = False,
) -> str:
    """The setup page. ``join_url`` is only given to visitors who may know the room token."""
    platform, wrong_browser = detect_platform(user_agent)
    name = escape(ca_name)
    ios_open = " open" if platform in ("ios", "other") else ""
    android_open = " open" if platform in ("android", "other") else ""

    wrong = ""
    if wrong_browser and platform == "ios":
        wrong = (
            '<div class="note warn"><strong>Please open this page in Safari.</strong> '
            "On an iPhone the certificate can only be installed from Safari, not from another browser "
            "or from inside another app. Copy the address of this page and paste it into Safari.</div>"
        )
    elif wrong_browser:
        wrong = (
            '<div class="note warn"><strong>Please open this page in Chrome.</strong> '
            "The karaoke page needs Chrome on Android: other browsers and the browsers built into apps "
            "do not use certificates you install yourself.</div>"
        )

    if join_url:
        link = escape(join_url, quote=True)
        qr = f'<p class="qr">{join_qr}</p><p class="small">Or scan this code with the phone\'s camera.</p>' if join_qr else ""
        last_step = (
            f'<p><a class="button" href="{link}">Open karaoke</a></p>{qr}'
            f'<p class="small">The link is <code>{escape(join_url)}</code>. '
            "It changes every time the karaoke app is restarted.</p>"
        )
    else:
        last_step = (
            "<p>Now scan the <strong>join code</strong> shown on the karaoke screen with your phone's camera. "
            f"It opens a link that starts with <code>https://{escape(lan_ip)}:{https_port}/m/</code>.</p>"
        )

    done_already = (
        '<div class="note">This page was opened over the secure connection, so this device already trusts '
        "the karaoke computer. You do not need to do anything here.</div>"
        if secure
        else ""
    )

    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Set up your phone for karaoke</title>
<style>{_CSS}</style>
</head>
<body>
<main>
<h1>Set up your phone for karaoke</h1>
<p>Your phone is going to be the microphone. Phones only allow a web page to use the microphone
when the connection is secure, so your phone has to trust this karaoke computer first.
You do this <strong>once per phone</strong>; it takes about a minute. Nothing leaves your home network.</p>
{done_already}{wrong}
<div class="note">
<strong>Before you start</strong>
<ul>
<li>The phone and the karaoke computer must be on the <strong>same Wi-Fi</strong>.</li>
<li>A <strong>guest Wi-Fi</strong>, or a router setting called <strong>client isolation</strong> (also "AP isolation"),
stops devices from reaching each other. If the karaoke page will not open, switch the phone to the normal home Wi-Fi.</li>
<li>For the owner of the karaoke computer: give it a fixed address in your router (a <strong>DHCP reservation</strong>),
so the karaoke link stays the same from one evening to the next.</li>
</ul>
</div>

<details{ios_open}>
<summary><h2>iPhone or iPad</h2></summary>
<ol>
<li>Use <strong>Safari</strong> for these steps. (The camera app opens Safari when you scan the setup code.)</li>
<li>Tap this button and choose <strong>Allow</strong>:<br>
<a class="button" href="/ca.crt">Download certificate</a><br>
<span class="small">A message says that the profile was downloaded.</span></li>
<li>Open the <strong>Settings</strong> app. Tap <span class="path">Profile Downloaded</span> near the top
(or <span class="path">General › VPN &amp; Device Management</span>), choose <strong>{name}</strong>,
then tap <strong>Install</strong>, enter your passcode, and tap <strong>Install</strong> again.</li>
<li>Still in Settings, go to <span class="path">General › About › Certificate Trust Settings</span>
and switch on <strong>full trust</strong> for <strong>{name}</strong>. Tap <strong>Continue</strong>.</li>
<li>Come back to this page for the last step below.</li>
</ol>
</details>

<details{android_open}>
<summary><h2>Android</h2></summary>
<ol>
<li>Use <strong>Chrome</strong> for these steps.</li>
<li>Your phone needs a <strong>screen lock</strong> (PIN, pattern or password). Android does not install certificates without one.</li>
<li>Tap this button. The file <strong>karaoke-ca.crt</strong> is saved to your Downloads:<br>
<a class="button" href="/ca.crt?download=1">Download certificate</a></li>
<li>Open the <strong>Settings</strong> app and go to
<span class="path">Security &amp; privacy › More security settings › Encryption &amp; credentials ›
Install a certificate › CA certificate</span>.<br>
<span class="small">The names differ a little between phone makers. If you cannot find it, search Settings for "CA certificate".</span></li>
<li>Tap <strong>Install anyway</strong>, confirm with your screen lock, and pick <strong>karaoke-ca.crt</strong> from Downloads.</li>
<li>Come back to this page for the last step below.<br>
<span class="small">Android may show a "network may be monitored" notice from now on.
That is its standard notice for any certificate you install yourself.</span></li>
</ol>
</details>

<div class="note">
<h2>Last step: open karaoke</h2>
{last_step}
<p class="small">If the phone still warns that the connection is not private, the certificate is not trusted yet:
go through the steps for your phone once more, and do not skip the trust switch (iPhone) or the "CA certificate" choice (Android).</p>
</div>

<details>
<summary><h2>More about the certificate</h2></summary>
<p>The certificate is called <strong>{name}</strong>. It was made by this karaoke computer and is only used
to secure the connection between phones and this computer at <code>{escape(lan_ip)}</code>.</p>
<p>Other formats: <a href="/ca.crt?download=1">karaoke-ca.crt</a> · <a href="/ca.pem">karaoke-ca.pem</a></p>
<p><strong>To remove it later</strong> — iPhone: Settings › General › VPN &amp; Device Management › {name} › Remove Profile.
Android: Settings › Security &amp; privacy › More security settings › Encryption &amp; credentials › User credentials.</p>
</details>
</main>
</body>
</html>
"""
