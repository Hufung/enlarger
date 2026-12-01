"""Render the app icon to real PNGs at 192/512 with a headless Chrome screenshot
of the SVG, so the PWA icons are the same mark as the favicon."""
import base64, json, os, socket, struct, subprocess, time, urllib.request
from urllib.parse import urlparse

PORT = 9225
CHR = '/root/.cache/ms-playwright/chromium-1255/chrome-linux-arm64/chrome'

page = """<!doctype html><html><body style="margin:0;background:#12141a">
<img src="/assets/icon.svg" style="width:512px;height:512px;display:block">
</body></html>"""
open('/root/enlarger/_icon_probe.html', 'w').write(page)

prof = '/tmp/chricon'
subprocess.run(['rm', '-rf', prof], check=False)
p = subprocess.Popen([CHR, '--headless=new', '--no-sandbox', '--disable-gpu',
                      '--disable-dev-shm-usage', f'--user-data-dir={prof}',
                      f'--remote-debugging-port={PORT}', '--window-size=512,512',
                      'about:blank'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
tgt = None
for _ in range(80):
    try:
        tgt = json.load(urllib.request.urlopen(f'http://127.0.0.1:{PORT}/json/list'))
        if any(t['type'] == 'page' for t in tgt):
            break
    except Exception:
        pass
    time.sleep(0.3)
ws_url = [t for t in tgt if t['type'] == 'page'][0]['webSocketDebuggerUrl']
u = urlparse(ws_url)
s = socket.create_connection((u.hostname, u.port))
key = base64.b64encode(os.urandom(16)).decode()
s.sendall((f'GET {u.path} HTTP/1.1\r\nHost: {u.hostname}:{u.port}\r\nUpgrade: websocket\r\n'
           f'Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n').encode())
buf = b''
while b'\r\n\r\n' not in buf:
    buf += s.recv(4096)

def send(obj):
    data = json.dumps(obj).encode()
    hdr = bytearray([0x81]); n = len(data)
    if n < 126: hdr.append(0x80 | n)
    elif n < 65536: hdr.append(0x80 | 126); hdr += struct.pack('>H', n)
    else: hdr.append(0x80 | 127); hdr += struct.pack('>Q', n)
    mask = os.urandom(4); hdr += mask
    s.sendall(bytes(hdr) + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

def recv():
    h = s.recv(2)
    if not h: return None
    ln = h[1] & 0x7F
    if ln == 126: ln = struct.unpack('>H', s.recv(2))[0]
    elif ln == 127: ln = struct.unpack('>Q', s.recv(8))[0]
    data = b''
    while len(data) < ln: data += s.recv(ln - len(data))
    return json.loads(data)

mid = 0
def call(method, params=None):
    global mid
    mid += 1
    send({'id': mid, 'method': method, 'params': params or {}})
    while True:
        m = recv()
        if m and m.get('id') == mid:
            return m.get('result', {})

call('Page.enable')
call('Emulation.setDeviceMetricsOverride', {'width': 512, 'height': 512, 'deviceScaleFactor': 1, 'mobile': False})
call('Page.navigate', {'url': 'http://127.0.0.1:8123/_icon_probe.html'})
time.sleep(2.5)
for size in (512, 192):
    r = call('Page.captureScreenshot', {'format': 'png',
            'clip': {'x': 0, 'y': 0, 'width': 512, 'height': 512, 'scale': 1}})
    out = f'/root/enlarger/assets/icon-{size}.png'
    raw = base64.b64decode(r['data'])
    tmp = f'/tmp/_icon_{size}.png'
    open(tmp, 'wb').write(raw)
    from PIL import Image
    im = Image.open(tmp).convert('RGBA')
    assert im.size == (512, 512), im.size
    im.resize((size, size), Image.LANCZOS).save(out)
    print(out, os.path.getsize(out), 'bytes', im.size, '->', (size, size))
p.kill()
os.remove('/root/enlarger/_icon_probe.html')
