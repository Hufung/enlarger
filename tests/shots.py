"""Render the LIVE app with an image processed, then assert geometry from pixels.
Vision is unavailable in this environment, so the check is numeric: DOM rects,
no overflow, one geometry for both A/B panes, and the readout populated."""
import base64, json, os, socket, struct, subprocess, time, urllib.request
from urllib.parse import urlparse
from PIL import Image

PORT = 9226
CHR = '/root/.cache/ms-playwright/chromium-1255/chrome-linux-arm64/chrome'
URL = 'https://hufung.github.io/enlarger/'

SETUP = """(async () => {
  const c = document.createElement('canvas'); c.width = 300; c.height = 213;
  const g = c.getContext('2d');
  const gr = g.createLinearGradient(0, 0, 0, 213);
  gr.addColorStop(0, '#5f8fc8'); gr.addColorStop(1, '#cbdcbe');
  g.fillStyle = gr; g.fillRect(0, 0, 300, 213);
  g.fillStyle = '#7d6354';
  for (let i = 0; i < 6; i++) g.fillRect(20 + i * 46, 90 + (i % 3) * 12, 30, 100);
  const b = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.8));
  await window.__app.acceptFile(new File([b], 'harbour.jpg', { type: 'image/jpeg' }));
  for (let i = 0; i < 300; i++) { const s = window.__app.state; if (!s.busy && s.result) break; await new Promise(r => setTimeout(r, 80)); }
  await new Promise(r => setTimeout(r, 500));
})()"""


def shot(width, height, out):
    prof = f'/tmp/chrshot{width}'
    subprocess.run(['rm', '-rf', prof], check=False)
    p = subprocess.Popen([CHR, '--headless=new', '--no-sandbox', '--disable-gpu',
                          '--disable-dev-shm-usage', f'--user-data-dir={prof}',
                          f'--remote-debugging-port={PORT}', f'--window-size={width},{height}',
                          'about:blank'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    tgt = None
    for _ in range(80):
        try:
            tgt = json.load(urllib.request.urlopen(f'http://127.0.0.1:{PORT}/json/list'))
            if any(t['type'] == 'page' for t in tgt):
                break
        except Exception:
            pass
        time.sleep(0.35)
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

    def call(method, params=None, timeout=45):
        nonlocal mid
        mid += 1
        send({'id': mid, 'method': method, 'params': params or {}})
        t0 = time.time()
        while time.time() - t0 < timeout:
            m = recv()
            if m and m.get('id') == mid:
                return m.get('result', {})
        raise TimeoutError(method)

    def js(expr, awaitp=True):
        r = call('Runtime.evaluate', {'expression': expr, 'awaitPromise': awaitp,
                                      'returnByValue': True, 'userGesture': True})
        if r.get('exceptionDetails'):
            raise RuntimeError(json.dumps(r['exceptionDetails'])[:300])
        return r.get('result', {}).get('value')

    call('Page.enable'); call('Runtime.enable')
    call('Emulation.setDeviceMetricsOverride', {'width': width, 'height': height,
                                                'deviceScaleFactor': 1, 'mobile': width < 600})
    call('Page.navigate', {'url': URL})
    time.sleep(3.5)
    js(SETUP)
    geo = js("""(() => {
      const rect = (e) => { const b = e.getBoundingClientRect();
        return [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)]; };
      const s = document.getElementById('srcCanvas'), r = document.getElementById('resultCanvas');
      const clipped = [...document.querySelectorAll('button, .cell .v, .cell .k, .cell .sub, .wordmark, .foot span')]
        .filter(e => e.scrollWidth > e.clientWidth + 1 || e.scrollHeight > e.clientHeight + 1)
        .map(e => (e.textContent || '').trim().slice(0, 24));
      return {
        stage: rect(document.getElementById('stage')), result: rect(r),
        panesSame: s.width === r.width && s.height === r.height,
        docW: document.documentElement.scrollWidth, winW: innerWidth,
        clipped, cells: [...document.querySelectorAll('.cell')].map(c => Math.round(c.getBoundingClientRect().height)),
        ctrlRows: [...new Set([...document.querySelectorAll('.controls > *')]
          .filter(e => e.offsetParent !== null).map(e => Math.round(e.getBoundingClientRect().y)))].length,
        readout: { src: document.getElementById('rSrc').textContent, out: document.getElementById('rOut').textContent,
                   edge: document.getElementById('rEdge').textContent, match: document.getElementById('rMatch').textContent,
                   size: document.getElementById('rSize').textContent },
        download: !document.getElementById('download').disabled,
        minTap: Math.min(...[...document.querySelectorAll('button')].map(b => Math.round(b.getBoundingClientRect().height))),
      };
    })()""")
    png = call('Page.captureScreenshot', {'format': 'png', 'captureBeyondViewport': True})
    open(out, 'wb').write(base64.b64decode(png['data']))
    p.kill()
    return geo


if __name__ == '__main__':
    for w, h, name in [(1280, 1000, '/tmp/live_desk.png'), (390, 844, '/tmp/live_mob.png')]:
        g = shot(w, h, name)
        im = Image.open(name).convert('RGB')
        print(f'\n{name}  {w}x{h} -> {im.size[0]}x{im.size[1]}  {os.path.getsize(name)} bytes')
        print(json.dumps(g))
