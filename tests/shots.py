"""Render the app with a real image loaded, at desktop + phone widths, and assert
geometry from pixels. Chrome screenshots are launched via CDP so the state (an
image already processed) is the one users see, not the empty shell."""
import base64, json, subprocess, sys, time, urllib.request, os
from PIL import Image, ImageStat

PORT = 9223
CHR = '/root/.cache/ms-playwright/chromium-1255/chrome-linux-arm64/chrome'

def shot(width, height, out, setup_js, dsf=1):
    prof = f'/tmp/chrshot{width}'
    subprocess.run(['rm', '-rf', prof], check=False)
    p = subprocess.Popen([CHR, '--headless=new', '--no-sandbox', '--disable-gpu',
                          '--disable-dev-shm-usage', f'--user-data-dir={prof}',
                          f'--remote-debugging-port={PORT}', f'--window-size={width},{height}',
                          'about:blank'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(60):
        try:
            tgt = json.load(urllib.request.urlopen(f'http://127.0.0.1:{PORT}/json/list'))
            if any(t['type'] == 'page' for t in tgt):
                break
        except Exception:
            pass
        time.sleep(0.4)
    ws_url = [t for t in tgt if t['type'] == 'page'][0]['webSocketDebuggerUrl']
    # minimal websocket client (no deps)
    import socket, struct
    from urllib.parse import urlparse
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
        hdr = bytearray([0x81])
        n = len(data)
        if n < 126:
            hdr.append(0x80 | n)
        elif n < 65536:
            hdr.append(0x80 | 126); hdr += struct.pack('>H', n)
        else:
            hdr.append(0x80 | 127); hdr += struct.pack('>Q', n)
        mask = os.urandom(4)
        hdr += mask
        s.sendall(bytes(hdr) + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def recv():
        h = s.recv(2)
        if not h:
            return None
        ln = h[1] & 0x7F
        if ln == 126:
            ln = struct.unpack('>H', s.recv(2))[0]
        elif ln == 127:
            ln = struct.unpack('>Q', s.recv(8))[0]
        data = b''
        while len(data) < ln:
            data += s.recv(ln - len(data))
        return json.loads(data)

    mid = 0
    def call(method, params=None, timeout=40):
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
            raise RuntimeError(json.dumps(r['exceptionDetails'])[:400])
        return r.get('result', {}).get('value')

    call('Page.enable')
    call('Runtime.enable')
    call('Emulation.setDeviceMetricsOverride', {'width': width, 'height': height,
                                                'deviceScaleFactor': dsf, 'mobile': width < 600})
    call('Page.navigate', {'url': 'http://127.0.0.1:8123/index.html'})
    time.sleep(2.0)
    js(setup_js)
    geo = js("""(() => {
      const r = (id) => { const e = document.getElementById(id); const b = e.getBoundingClientRect();
        return [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)]; };
      const stages = ['.stage', '.rake'];
      const d = document.documentElement;
      return {
        stage: r('stage'), src: r('srcCanvas'), res: r('resultCanvas'),
        controls: r('download'), readout: document.querySelector('.readout').getBoundingClientRect().height,
        docW: d.scrollWidth, winW: innerWidth, docH: d.scrollHeight,
        split: getComputedStyle(document.getElementById('stage')).getPropertyValue('--split').trim(),
        cells: [...document.querySelectorAll('.cell')].map(c => Math.round(c.getBoundingClientRect().height)),
        ctrlRows: [...document.querySelectorAll('.controls > *')].map(e => Math.round(e.getBoundingClientRect().y)),
      };
    })()""")
    png = call('Page.captureScreenshot', {'format': 'png', 'captureBeyondViewport': True})
    open(out, 'wb').write(base64.b64decode(png['data']))
    p.kill()
    return geo

SETUP = """(async () => {
  const b = await (await fetch('/tests/fixture_small.jpg')).blob();
  await window.__app.acceptFile(new File([b], 'fixture_small.jpg', {type:'image/jpeg'}));
  for (let i=0;i<200;i++){ const s=window.__app.state; if(!s.busy&&s.result) break; await new Promise(r=>setTimeout(r,100)); }
  await new Promise(r=>setTimeout(r,400));
})()"""

for w, h, name in [(1280, 900, '/tmp/shot_desk.png'), (390, 844, '/tmp/shot_mob.png')]:
    g = shot(w, h, name, SETUP)
    print(f'\n{name}  ({w}x{h})')
    print(json.dumps(g, indent=None))
    im = Image.open(name).convert('RGB')
    print('image', im.size, 'bytes', os.path.getsize(name))
    px = list(im.getdata())
    dark = sum(1 for p in px if sum(p) < 120) / len(px)
    print('dark fraction %.3f' % dark)
